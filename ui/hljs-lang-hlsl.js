// HLSL grammar for highlight.js (vendored-style, lazy-loaded like the rest).
export default function hlsl(hljs) {
  return {
    name: "HLSL",
    keywords: {
      keyword: "cbuffer tbuffer struct class interface technique pass return if else for while do break continue discard in out inout const static uniform register packoffset row_major column_major",
      type: "float float2 float3 float4 half half2 half3 half4 int int2 int3 int4 uint bool float4x4 float3x3 matrix vector Texture2D TextureCube SamplerState Buffer RWTexture2D",
      built_in: "mul saturate lerp normalize length dot cross reflect refract pow sqrt rsqrt abs min max clamp step smoothstep frac floor ceil sin cos tan exp log",
    },
    contains: [
      hljs.C_LINE_COMMENT_MODE,
      hljs.C_BLOCK_COMMENT_MODE,
      { className: "meta", begin: /^\s*#\w+.*$/ },
      { className: "number", begin: /\b\d+\.\d*(?:[eE][+-]?\d+)?f?\b|\b\.\d+f?\b|\b\d+\b/ },
      { className: "symbol", begin: /:\s*(?:SV_\w+|POSITION\d*|COLOR\d*|TEXCOORD\d*|NORMAL\d*|TANGENT\d*)/ },
    ],
  };
}
