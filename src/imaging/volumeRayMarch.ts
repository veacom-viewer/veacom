// The 3D view's ray march (components/VolumeView.tsx): the shaders of one quad that fills the canvas.

import { cutGrey } from './sliceCut';

/** Colours a shown segmentation's labels can take; 0 is no label. */
export const MAX_SEGMENT_COLORS = 64;

export const rayMarchVertex = /* glsl */ `
  out vec2 vNdc;
  void main() {
    vNdc = position.xy;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

interface RayMarchReads {
  /** The volume texture's sampler: whole numbers as such, or floats and fractions of a type's largest whole number. */
  sampler: 'sampler3D' | 'isampler3D' | 'usampler3D';
  /** What the texture's fractions are fractions of; 1 when it holds the values themselves. */
  largest: number;
  /** Between voxels, read with the GPU's own filter. It is several times quicker than working the value out from the eight
   * voxels around, and rounds the place to 1/256 of a voxel. */
  filtered: boolean;
  /** Whether the view is cut at a slice. A program of its own: the code of the cut alone slows a moving view by up to a fifth. */
  cut: boolean;
}

/**
 * The fragment shader. A sample's picture does not depend on what is skipped: samples stay on one grid along the ray, blocks
 * whose highest value (coarseGrid in volumeBricks.ts) is below the threshold are stepped over, and the mask is read only
 * where it can matter: in blocks with padding in reach, and in the box around carved and left-out voxels.
 */
export const rayMarchFragment = ({ sampler, largest, filtered, cut }: RayMarchReads) => /* glsl */ `
  precision highp sampler3D;
  precision highp isampler3D;
  precision highp usampler3D;
  uniform ${sampler} uVolume;
  uniform sampler3D uMask;
  uniform sampler3D uCoarse;
  uniform vec3 uDimensions;
  uniform vec3 uCoarseDimensions;
  uniform vec3 uCropMin;
  uniform vec3 uCropMax;
  uniform vec3 uCarvedMin;
  uniform vec3 uCarvedMax;
  uniform mat4 uInverseViewProjection;
  uniform mat4 uWorldToIndex;
  uniform vec3 uCameraPosition;
  uniform float uThreshold;
  uniform float uRamp;
  uniform float uStep;
  uniform float uIndexStep;
  uniform sampler3D uLabels;
  uniform bool uHasLabels;
  uniform vec3 uLabelMin;
  uniform vec3 uLabelSize;
  uniform vec3 uLabelColors[${MAX_SEGMENT_COLORS}];${cut ? `
  // The view cut at a slice: what stays has a positive distance to this plane (display voxels), and the slice itself shows
  // on the cut in its pane's greys (SliceCut's window), where the view shows what is there.
  uniform vec4 uCutPlane;
  uniform vec4 uCutWindow;
  float cutGrey(float value) {
    float center = uCutWindow.x, width = uCutWindow.y, curve = uCutWindow.z;
    float grey = ${cutGrey};
    return uCutWindow.w > 0.5 ? 1.0 - grey : grey;
  }` : ''}
  in vec2 vNdc;
  out vec4 outColor;

  int labelAt(ivec3 q) {
    ivec3 r = q - ivec3(uLabelMin);
    if (any(lessThan(r, ivec3(0))) || any(greaterThanEqual(r, ivec3(uLabelSize)))) return 0;
    return int(texelFetch(uLabels, r, 0).r * 255.0 + 0.5);
  }
  float occupied(ivec3 q) { return labelAt(q) > 0 ? 1.0 : 0.0; }

  // Exponent bits, not GLSL's isnan or isinf: ANGLE's Direct3D shader compiler on Windows may optimise those away.
  bool finiteValue(float value) { return (floatBitsToUint(value) & 0x7f800000u) != 0x7f800000u; }
  ivec3 inside(ivec3 q) { return clamp(q, ivec3(0), ivec3(uDimensions) - 1); }
  float voxelAt(ivec3 q) { return ${largest === 1 ? 'float(texelFetch(uVolume, inside(q), 0).r)' : `round(texelFetch(uVolume, inside(q), 0).r * ${largest}.0)`}; }
  bool paddingAt(ivec3 q) { return texelFetch(uMask, inside(q), 0).r > 2.5 / 255.0; }
  // Whether the voxel nearest to a place is padding, carved away or left out. The sampler rounds the place, so near padding
  // the voxel is also looked up as it is: no sample in a padding voxel is drawn.
  bool hiddenAt(vec3 p, bool padded) {
    return textureLod(uMask, (p + 0.5) / uDimensions, 0.0).r > 0.0 || (padded && paddingAt(ivec3(floor(p + 0.5))));
  }
  // What stands for a voxel that is not shown: below the threshold, so the shading sees an edge there.
  float emptyValue() { return max(-3.402823e38, uThreshold - max(uRamp, 1.0)); }

  ${filtered ? /* glsl */ `float valueAt(vec3 p) { return textureLod(uVolume, (p + 0.5) / uDimensions, 0.0).r * ${largest}.0; }`
    : /* glsl */ `float valueAt(vec3 p) {
    ivec3 q = ivec3(floor(p));
    vec3 f = fract(p);
    vec4 near = vec4(voxelAt(q), voxelAt(q + ivec3(0,1,0)), voxelAt(q + ivec3(0,0,1)), voxelAt(q + ivec3(0,1,1)));
    vec4 far = vec4(voxelAt(q + ivec3(1,0,0)), voxelAt(q + ivec3(1,1,0)), voxelAt(q + ivec3(1,0,1)), voxelAt(q + ivec3(1,1,1)));
    vec4 row = mix(near, far, f.x);
    vec2 plane = mix(row.xz, row.yw, f.y);
    return mix(plane.x, plane.y, f.z);
  }`}
  // With padding in reach: the value from the voxels that are not padding.
  float valueBesidePadding(vec3 p) {
    ivec3 q = ivec3(floor(p));
    vec3 f = fract(p);
    float total = 0.0, weight = 0.0;
    for (int corner = 0; corner < 8; corner++) {
      ivec3 offset = ivec3(corner & 1, (corner >> 1) & 1, corner >> 2);
      vec3 share = mix(1.0 - f, f, vec3(offset));
      float w = share.x * share.y * share.z, value = voxelAt(q + offset);
      if (w > 0.0 && !paddingAt(q + offset) && finiteValue(value)) { total += value * w; weight += w; }
    }
    return weight > 0.0 ? total / weight : emptyValue();
  }

  bool intersectBox(vec3 origin, vec3 direction, vec3 low, vec3 high, inout float entry, inout float exitAt) {
    for (int axis = 0; axis < 3; axis++) {
      if (abs(direction[axis]) < 1e-10) {
        if (origin[axis] < low[axis] || origin[axis] > high[axis]) return false;
      } else {
        float a = (low[axis] - origin[axis]) / direction[axis];
        float b = (high[axis] - origin[axis]) / direction[axis];
        entry = max(entry, min(a,b));
        exitAt = min(exitAt, max(a,b));
      }
    }
    return entry <= exitAt;
  }

  void main() {
    vec4 farPoint = uInverseViewProjection * vec4(vNdc, 1.0, 1.0);
    vec3 direction = normalize(farPoint.xyz / farPoint.w - uCameraPosition);
    vec3 originIndex = (uWorldToIndex * vec4(uCameraPosition, 1.0)).xyz;
    vec3 directionIndex = mat3(uWorldToIndex) * direction;
    float entry = 0.0, exitAt = 1e20;
    bool inView = intersectBox(originIndex, directionIndex, uCropMin, uCropMax, entry, exitAt);${cut ? `
    bool throughSlice = false;
    float side = dot(uCutPlane, vec4(originIndex, 1.0)), rate = dot(uCutPlane.xyz, directionIndex);
    if (rate > 0.0) { throughSlice = -side / rate > entry; entry = max(entry, -side / rate); }
    else if (rate < 0.0) exitAt = min(exitAt, -side / rate);
    inView = inView && entry <= exitAt && (rate != 0.0 || side >= 0.0);` : ''}
    if (!inView) {
      outColor = vec4(0.025, 0.035, 0.045, 1.0);
      return;
    }
    mat3 normalMatrix = transpose(mat3(uWorldToIndex));
    float labelEntry = 1e20;
    if (uHasLabels) {
      float labelFrom = entry, labelTo = exitAt;
      if (intersectBox(originIndex, directionIndex, uLabelMin - 1.0, uLabelMin + uLabelSize + 1.0, labelFrom, labelTo)) labelEntry = labelFrom;
    }
    float fastestAxis = max(max(abs(directionIndex.x), abs(directionIndex.y)), abs(directionIndex.z));
    float stepSize = max(min(uStep, uIndexStep / fastestAxis), (exitAt - entry) / 2047.0);
    float thresholdFloor = uThreshold - 10.0;
    ivec3 lastBlock = ivec3(uCoarseDimensions) - 1;
    vec4 accumulated = vec4(0.0);${cut ? `
    if (throughSlice) {
      vec3 p = originIndex + entry * directionIndex;
      bool padded = texelFetch(uCoarse, clamp(ivec3(floor(p * 0.125)), ivec3(0), lastBlock), 0).g > 0.5;
      bool masked = padded || (all(greaterThan(p, uCarvedMin)) && all(lessThan(p, uCarvedMax)));
      int label = uHasLabels ? labelAt(ivec3(floor(p + 0.5))) : 0;
      if (label > 0) accumulated = vec4(uLabelColors[min(label, ${MAX_SEGMENT_COLORS - 1})], 1.0);
      else if (!(masked && hiddenAt(p, padded))) {
        float value = padded ? valueBesidePadding(p) : valueAt(p);
        accumulated.a = smoothstep(thresholdFloor, uThreshold + 0.25 * uRamp, value);
        accumulated.rgb = vec3(cutGrey(value)) * accumulated.a;
      }
    }` : ''}
    for (int i = 0; i < 2048; i++) {
      float at = entry + (float(i) + 0.5) * stepSize;
      if (at > exitAt || accumulated.a > 0.985) break;
      vec3 p = originIndex + at * directionIndex;
      bool nearLabels = uHasLabels && !any(lessThan(p, uLabelMin - 1.0)) && !any(greaterThan(p, uLabelMin + uLabelSize + 1.0));
      ivec3 cell = clamp(ivec3(floor(p * 0.125)), ivec3(0), lastBlock);
      vec2 block = texelFetch(uCoarse, cell, 0).rg;
      if (!nearLabels && block.r <= thresholdFloor) {
        vec3 blockMin = vec3(cell) * 8.0, blockMax = blockMin + 8.0;
        float tExit = exitAt;
        if (abs(directionIndex.x) > 1e-8) tExit = min(tExit, ((directionIndex.x > 0.0 ? blockMax.x : blockMin.x) - originIndex.x) / directionIndex.x);
        if (abs(directionIndex.y) > 1e-8) tExit = min(tExit, ((directionIndex.y > 0.0 ? blockMax.y : blockMin.y) - originIndex.y) / directionIndex.y);
        if (abs(directionIndex.z) > 1e-8) tExit = min(tExit, ((directionIndex.z > 0.0 ? blockMax.z : blockMin.z) - originIndex.z) / directionIndex.z);
        if (labelEntry > at) tExit = min(tExit, labelEntry);
        int nextI = int(ceil((tExit - entry) / stepSize - 0.5)) - 1;
        if (nextI > i) i = nextI;
        continue;
      }
      if (nearLabels) {
        // A shown segmentation is drawn opaque in its colour where the ray first enters it.
        ivec3 q = ivec3(floor(p + 0.5));
        int label = labelAt(q);
        if (label > 0) {
          vec3 inward = vec3(occupied(q - ivec3(1,0,0)) - occupied(q + ivec3(1,0,0)),
            occupied(q - ivec3(0,1,0)) - occupied(q + ivec3(0,1,0)), occupied(q - ivec3(0,0,1)) - occupied(q + ivec3(0,0,1)));
          vec3 worldNormal = normalMatrix * inward;
          vec3 normal = length(worldNormal) > 0.0001 ? normalize(worldNormal) : -direction;
          vec3 color = uLabelColors[min(label, ${MAX_SEGMENT_COLORS - 1})] * (0.35 + 0.65 * abs(dot(normal, direction)));
          accumulated.rgb += (1.0 - accumulated.a) * color;
          accumulated.a = 1.0;
          break;
        }
      }
      bool padded = block.g > 0.5;
      bool masked = padded || (all(greaterThan(p, uCarvedMin)) && all(lessThan(p, uCarvedMax)));
      if (masked && hiddenAt(p, padded)) continue;
      float value = padded ? valueBesidePadding(p) : valueAt(p);
      float density = smoothstep(thresholdFloor, uThreshold + uRamp, value);
      if (density > 0.001) {
        float alpha = 1.0 - exp(-density * stepSize * 0.8);
        vec3 gradient;
        if (masked) {
          gradient = vec3(0.0);
          for (int side = 0; side < 6; side++) {
            vec3 offset = vec3((side >> 1) == 0, (side >> 1) == 1, (side >> 1) == 2) * ((side & 1) == 0 ? 1.0 : -1.0), q = p + offset;
            gradient += offset * (hiddenAt(q, padded) ? emptyValue() : padded ? valueBesidePadding(q) : valueAt(q));
          }
        } else gradient = vec3(
          valueAt(p + vec3(1,0,0)) - valueAt(p - vec3(1,0,0)),
          valueAt(p + vec3(0,1,0)) - valueAt(p - vec3(0,1,0)),
          valueAt(p + vec3(0,0,1)) - valueAt(p - vec3(0,0,1))
        );
        vec3 worldGradient = normalMatrix * gradient;
        bool finiteGradient = finiteValue(worldGradient.x) && finiteValue(worldGradient.y) && finiteValue(worldGradient.z);
        vec3 normal = finiteGradient && length(worldGradient) > 0.0001 ? normalize(worldGradient) : -direction;
        float light = 0.23 + 0.77 * abs(dot(normal, direction));
        float level = clamp((value - uThreshold) / max(3.0 * uRamp, 1.0), 0.0, 1.0);
        vec3 color = mix(vec3(0.66,0.50,0.35), vec3(0.98,0.95,0.85), level) * light;
        accumulated.rgb += (1.0 - accumulated.a) * color * alpha;
        accumulated.a += (1.0 - accumulated.a) * alpha;
      }
    }
    outColor = vec4(accumulated.rgb + (1.0 - accumulated.a) * vec3(0.025,0.035,0.045), 1.0);
  }
`;
