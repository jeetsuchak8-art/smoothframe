#include <metal_stdlib>
using namespace metal;

constant float FLOW_MAX = 0.14f;

struct MatchParams {
    int hasCoarse;
    int radius;
    int subpixel;
    float _pad;
    float2 texelSize;
    float2 coarseTexelSize;
};

struct SynthParams {
    float alpha;
    int mode;           // 0 = original, 1 = blend, 2 = flow, 3 = vectors
    int sceneCut;
    float strength;
    float masking;
    int splitEnabled;
    float splitPos;
    float _pad;
    float2 viewportSize;
    float2 contentOrigin; // normalized 0..1 top-left inside drawable
    float2 contentSize;   // normalized 0..1 aspect-fitted width/height
};

struct VertOut {
    float4 position [[position]];
    float2 uv;
};

constexpr sampler linearSampler(coord::normalized, address::clamp_to_edge, filter::linear);
constexpr sampler nearestSampler(coord::normalized, address::clamp_to_edge, filter::nearest);

// 4-tap box downsample preserving RGB + perceived Luma in A
kernel void downsampleKernel(
    texture2d<float, access::sample> inTex [[texture(0)]],
    texture2d<float, access::write> outTex [[texture(1)]],
    uint2 gid [[thread_position_in_grid]])
{
    uint outW = outTex.get_width();
    uint outH = outTex.get_height();
    if (gid.x >= outW || gid.y >= outH) return;

    float2 uv = (float2(gid) + 0.5f) / float2(outW, outH);
    float2 o = 0.5f / float2(inTex.get_width(), inTex.get_height());

    float3 rgb = (
        inTex.sample(linearSampler, clamp(uv + float2(-o.x, -o.y), 0.0f, 1.0f)).rgb +
        inTex.sample(linearSampler, clamp(uv + float2( o.x, -o.y), 0.0f, 1.0f)).rgb +
        inTex.sample(linearSampler, clamp(uv + float2(-o.x,  o.y), 0.0f, 1.0f)).rgb +
        inTex.sample(linearSampler, clamp(uv + float2( o.x,  o.y), 0.0f, 1.0f)).rgb
    ) * 0.25f;

    float luma = dot(rgb, float3(0.299f, 0.587f, 0.114f));
    outTex.write(float4(rgb, luma), gid);
}

// Compact 16x9 block-averaged MAD for scene-cut & duplicate frame detection
kernel void diffKernel(
    texture2d<float, access::sample> prevTex [[texture(0)]],
    texture2d<float, access::sample> currTex [[texture(1)]],
    texture2d<float, access::write> outTex [[texture(2)]],
    uint2 gid [[thread_position_in_grid]])
{
    uint w = outTex.get_width();
    uint h = outTex.get_height();
    if (gid.x >= w || gid.y >= h) return;

    float2 cellSize = 1.0f / float2(w, h);
    float2 base = float2(gid) * cellSize;
    float acc = 0.0f;

    for (int y = 0; y < 4; y++) {
        for (int x = 0; x < 4; x++) {
            float2 p = clamp(base + (float2(x, y) + 0.5f) * (cellSize * 0.25f), 0.0f, 1.0f);
            float3 d = abs(prevTex.sample(linearSampler, p).rgb - currTex.sample(linearSampler, p).rgb);
            acc += dot(d, float3(0.333333f));
        }
    }
    float mad = acc / 16.0f;
    outTex.write(float4(mad, mad, mad, 1.0f), gid);
}

static inline float patchCost(
    texture2d<float, access::sample> prevTex,
    texture2d<float, access::sample> currTex,
    float2 uv,
    float2 halfVec,
    float2 texelSize)
{
    float2 p0 = uv - halfVec;
    float2 p1 = uv + halfVec;
    float oob = 0.0f;
    if (p0.x < 0.0f || p0.x > 1.0f || p0.y < 0.0f || p0.y > 1.0f) oob += 0.35f;
    if (p1.x < 0.0f || p1.x > 1.0f || p1.y < 0.0f || p1.y > 1.0f) oob += 0.35f;

    float cost = 0.0f;
    for (int dy = -1; dy <= 1; dy++) {
        for (int dx = -1; dx <= 1; dx++) {
            float2 off = float2(dx, dy) * texelSize;
            float4 a = prevTex.sample(linearSampler, clamp(p0 + off, 0.0f, 1.0f));
            float4 b = currTex.sample(linearSampler, clamp(p1 + off, 0.0f, 1.0f));
            float w = (dx == 0 && dy == 0) ? 2.0f : 1.0f;
            float3 cd = abs(a.rgb - b.rgb);
            float ld = abs(a.a - b.a);
            cost += w * (dot(cd, float3(0.35f, 0.45f, 0.20f)) + ld * 0.75f);
        }
    }
    return cost * 0.1f + oob;
}

// Hierarchical coarse-to-fine symmetric midpoint block matching (native rgba16Float flow)
kernel void blockMatchKernel(
    texture2d<float, access::sample> prevTex [[texture(0)]],
    texture2d<float, access::sample> currTex [[texture(1)]],
    texture2d<float, access::sample> coarseFlow [[texture(2)]],
    texture2d<float, access::write> outFlow [[texture(3)]],
    constant MatchParams& params [[buffer(0)]],
    uint2 gid [[thread_position_in_grid]])
{
    uint w = outFlow.get_width();
    uint h = outFlow.get_height();
    if (gid.x >= w || gid.y >= h) return;

    float2 uv = (float2(gid) + 0.5f) / float2(w, h);
    float2 seed = float2(0.0f);
    float bestCost = patchCost(prevTex, currTex, uv, float2(0.0f), params.texelSize);
    float2 bestHalf = float2(0.0f);
    float maxHalf = FLOW_MAX * 0.5f;

    if (params.hasCoarse != 0) {
        float2 c[5];
        c[0] = coarseFlow.sample(linearSampler, uv).xy * 0.5f;
        c[1] = coarseFlow.sample(linearSampler, clamp(uv + float2( params.coarseTexelSize.x, 0.0f), 0.0f, 1.0f)).xy * 0.5f;
        c[2] = coarseFlow.sample(linearSampler, clamp(uv + float2(-params.coarseTexelSize.x, 0.0f), 0.0f, 1.0f)).xy * 0.5f;
        c[3] = coarseFlow.sample(linearSampler, clamp(uv + float2(0.0f,  params.coarseTexelSize.y), 0.0f, 1.0f)).xy * 0.5f;
        c[4] = coarseFlow.sample(linearSampler, clamp(uv + float2(0.0f, -params.coarseTexelSize.y), 0.0f, 1.0f)).xy * 0.5f;

        for (int i = 0; i < 5; i++) {
            float2 cand = clamp(c[i], float2(-maxHalf), float2(maxHalf));
            float cost = patchCost(prevTex, currTex, uv, cand, params.texelSize) + length(cand) * 0.06f;
            if (cost < bestCost) {
                bestCost = cost;
                bestHalf = cand;
            }
        }
        seed = bestHalf;
    }

    int R = params.radius;
    float regScale = (params.hasCoarse != 0) ? 0.07f : 0.14f;
    for (int y = -3; y <= 3; y++) {
        if (abs(y) > R) continue;
        for (int x = -3; x <= 3; x++) {
            if (abs(x) > R || (x == 0 && y == 0)) continue;
            float2 d = seed + float2(x, y) * params.texelSize;
            if (abs(d.x) > maxHalf || abs(d.y) > maxHalf) continue;
            float cost = patchCost(prevTex, currTex, uv, d, params.texelSize) + length(d) * regScale;
            if (cost < bestCost) {
                bestCost = cost;
                bestHalf = d;
            }
        }
    }

    if (params.subpixel != 0) {
        float2 base = bestHalf;
        float2 dirs[4] = {
            float2( 0.5f,  0.0f) * params.texelSize,
            float2(-0.5f,  0.0f) * params.texelSize,
            float2( 0.0f,  0.5f) * params.texelSize,
            float2( 0.0f, -0.5f) * params.texelSize
        };
        for (int i = 0; i < 4; i++) {
            float2 d = clamp(base + dirs[i], float2(-maxHalf), float2(maxHalf));
            float cost = patchCost(prevTex, currTex, uv, d, params.texelSize) + length(d) * 0.07f;
            if (cost < bestCost) {
                bestCost = cost;
                bestHalf = d;
            }
        }
    }

    float2 fullFlow = bestHalf * 2.0f;
    outFlow.write(float4(fullFlow.x, fullFlow.y, 1.0f - clamp(bestCost, 0.0f, 1.0f), 1.0f), gid);
}

// Edge-aware bilateral consensus vector smoothing
kernel void smoothFlowKernel(
    texture2d<float, access::sample> inFlow [[texture(0)]],
    texture2d<float, access::sample> guideTex [[texture(1)]],
    texture2d<float, access::write> outFlow [[texture(2)]],
    uint2 gid [[thread_position_in_grid]])
{
    uint w = outFlow.get_width();
    uint h = outFlow.get_height();
    if (gid.x >= w || gid.y >= h) return;

    float2 texel = 1.0f / float2(w, h);
    float2 uv = (float2(gid) + 0.5f) / float2(w, h);
    float2 centerV = inFlow.sample(nearestSampler, uv).xy;
    float3 centerC = guideTex.sample(linearSampler, uv).rgb;

    float2 sumV = centerV * 1.5f;
    float sumW = 1.5f;

    for (int y = -1; y <= 1; y++) {
        for (int x = -1; x <= 1; x++) {
            if (x == 0 && y == 0) continue;
            float2 nuv = clamp(uv + float2(x, y) * texel, 0.0f, 1.0f);
            float2 nv = inFlow.sample(nearestSampler, nuv).xy;
            float3 nc = guideTex.sample(linearSampler, nuv).rgb;

            float wSpatial = (x == 0 || y == 0) ? 1.0f : 0.7f;
            float wColor = exp(-length(nc - centerC) * 6.5f);
            float wVec = exp(-(length(nv - centerV) / FLOW_MAX) * 3.8f);
            float weight = wSpatial * (0.25f + 0.75f * wColor) * (0.2f + 0.8f * wVec);

            sumV += nv * weight;
            sumW += weight;
        }
    }

    float2 outV = sumV / max(sumW, 0.0001f);
    outFlow.write(float4(outV.x, outV.y, 1.0f, 1.0f), gid);
}

// Fullscreen triangle vertex shader (top-left UV origin matches Metal/FFmpeg BGRA rows)
vertex VertOut vertexMain(uint vid [[vertex_id]]) {
    float2 pos = float2(
        (vid == 1) ? 3.0f : -1.0f,
        (vid == 2) ? 3.0f : -1.0f
    );
    VertOut out;
    out.position = float4(pos, 0.0f, 1.0f);
    out.uv = float2(pos.x * 0.5f + 0.5f, 1.0f - (pos.y * 0.5f + 0.5f));
    return out;
}

static inline float3 hsv2rgb(float3 c) {
    float4 K = float4(1.0f, 2.0f / 3.0f, 1.0f / 3.0f, 3.0f);
    float3 p = abs(fract(c.xxx + K.xyz) * 6.0f - K.www);
    return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0f, 1.0f), c.y);
}

static inline float segmentDist(float2 p, float2 a, float2 b) {
    float2 pa = p - a;
    float2 ba = b - a;
    float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6f), 0.0f, 1.0f);
    return length(pa - ba * h);
}

static inline float3 renderVectors(
    float2 uv,
    float2 pixelSize,
    texture2d<float, access::sample> currTex,
    texture2d<float, access::sample> flowTex)
{
    float3 base = currTex.sample(linearSampler, uv).rgb;
    float luma = dot(base, float3(0.299f, 0.587f, 0.114f));
    float3 dimmed = mix(float3(luma), base, 0.35f) * 0.42f;

    float2 v = flowTex.sample(linearSampler, uv).xy;
    float mag = clamp(length(v) / (FLOW_MAX * 0.32f), 0.0f, 1.0f);
    float hue = atan2(v.y, v.x) / 6.2831853f + 0.5f;
    float3 col = mix(dimmed, hsv2rgb(float3(hue, 0.78f, 1.0f)), mag * 0.46f);

    float cellPx = clamp(floor(min(pixelSize.x, pixelSize.y) / 18.0f), 26.0f, 48.0f);
    float2 fragPx = uv * pixelSize;
    float2 cellCenterPx = (floor(fragPx / cellPx) + 0.5f) * cellPx;
    float2 cellV = flowTex.sample(linearSampler, cellCenterPx / pixelSize).xy;
    float2 vecPx = cellV * pixelSize;
    float vecLen = length(vecPx);

    if (vecLen > 1.2f) {
        float2 dir = vecPx / vecLen;
        float drawnLen = min(vecLen * 0.75f, cellPx * 0.44f);
        float2 local = fragPx - cellCenterPx;
        float2 tail = -dir * (drawnLen * 0.42f);
        float2 tip = dir * (drawnLen * 0.58f);
        float2 perp = float2(-dir.y, dir.x);
        float headLen = clamp(drawnLen * 0.38f, 3.5f, 7.0f);

        float dShaft = segmentDist(local, tail, tip);
        float dHead = min(
            segmentDist(local, tip, tip - dir * headLen + perp * (headLen * 0.58f)),
            segmentDist(local, tip, tip - dir * headLen - perp * (headLen * 0.58f))
        );
        float alpha = 1.0f - smoothstep(0.8f, 2.0f, min(dShaft, dHead));
        float aHue = atan2(cellV.y, cellV.x) / 6.2831853f + 0.5f;
        float3 aCol = mix(float3(0.95f, 0.96f, 0.98f), hsv2rgb(float3(aHue, 0.55f, 1.0f)), 0.35f);
        col = mix(col, aCol, alpha * clamp(0.45f + vecLen * 0.08f, 0.45f, 0.95f));
    } else {
        float dDot = length(fragPx - cellCenterPx);
        col = mix(col, float3(0.62f, 0.66f, 0.72f), (1.0f - smoothstep(0.7f, 1.6f, dDot)) * 0.35f);
    }
    return col;
}

fragment float4 fragmentMain(
    VertOut in [[stage_in]],
    texture2d<float, access::sample> prevTex [[texture(0)]],
    texture2d<float, access::sample> currTex [[texture(1)]],
    texture2d<float, access::sample> flowTex [[texture(2)]],
    constant SynthParams& params [[buffer(0)]])
{
    // Map drawable UV into aspect-fitted video rect
    float2 vUv = (in.uv - params.contentOrigin) / max(params.contentSize, float2(1e-5f));
    if (vUv.x < 0.0f || vUv.x > 1.0f || vUv.y < 0.0f || vUv.y > 1.0f) {
        return float4(0.024f, 0.027f, 0.031f, 1.0f); // Matte cinema letterbox
    }

    if (params.splitEnabled != 0) {
        float linePx = abs(vUv.x - params.splitPos) * (params.viewportSize.x * params.contentSize.x);
        if (linePx < 1.35f) {
            return float4(0.96f, 0.96f, 0.97f, 1.0f);
        }
        if (vUv.x < params.splitPos) {
            return float4(currTex.sample(linearSampler, vUv).rgb, 1.0f);
        }
    }

    float3 col;
    if (params.mode == 0) {
        col = currTex.sample(linearSampler, vUv).rgb;
    } else if (params.mode == 1) {
        float effT = mix(1.0f, params.alpha, params.strength);
        if (params.sceneCut != 0) {
            col = (params.alpha < 0.5f)
                ? prevTex.sample(linearSampler, vUv).rgb
                : currTex.sample(linearSampler, vUv).rgb;
        } else {
            col = mix(prevTex.sample(linearSampler, vUv).rgb, currTex.sample(linearSampler, vUv).rgb, effT);
        }
    } else if (params.mode == 3) {
        float2 videoPx = max(params.viewportSize * params.contentSize, float2(1.0f));
        col = (params.sceneCut != 0)
            ? currTex.sample(linearSampler, vUv).rgb
            : renderVectors(vUv, videoPx, currTex, flowTex);
    } else {
        if (params.sceneCut != 0) {
            col = (params.alpha < 0.5f)
                ? prevTex.sample(linearSampler, vUv).rgb
                : currTex.sample(linearSampler, vUv).rgb;
        } else {
            float effT = mix(1.0f, params.alpha, params.strength);
            float2 v = flowTex.sample(linearSampler, vUv).xy * params.strength;
            float2 p0 = vUv - v * effT;
            float2 p1 = vUv + v * (1.0f - effT);

            float3 c0 = prevTex.sample(linearSampler, clamp(p0, 0.0f, 1.0f)).rgb;
            float3 c1 = currTex.sample(linearSampler, clamp(p1, 0.0f, 1.0f)).rgb;
            float3 flowRgb = mix(c0, c1, effT);

            float3 blendRgb = mix(prevTex.sample(linearSampler, vUv).rgb, currTex.sample(linearSampler, vUv).rgb, effT);
            float oob = (p0.x < 0.0f || p0.x > 1.0f || p0.y < 0.0f || p0.y > 1.0f ||
                         p1.x < 0.0f || p1.x > 1.0f || p1.y < 0.0f || p1.y > 1.0f) ? 1.0f : 0.0f;
            float badness = smoothstep(mix(0.65f, 0.14f, params.masking), mix(1.25f, 0.42f, params.masking), length(c0 - c1));
            float trust = 1.0f - max(badness, oob * 0.65f) * clamp(params.masking * 1.15f, 0.0f, 1.0f);
            col = mix(blendRgb, flowRgb, clamp(trust, 0.0f, 1.0f));
        }
    }

    return float4(col, 1.0f);
}
