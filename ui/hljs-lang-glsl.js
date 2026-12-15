// GLSL grammar for highlight.js (vendored-style, lazy-loaded like the rest).
export default function glsl(hljs) {
  return {
    name: "GLSL",
    keywords: {
      keyword: "attribute const uniform varying break continue do for while if else in out inout float int void bool true false lowp mediump highp precision invariant discard return struct layout",
      type: "vec2 vec3 vec4 ivec2 ivec3 ivec4 bvec2 bvec3 bvec4 mat2 mat3 mat4 mat2x3 mat3x4 sampler2D samplerCube sampler3D",
      built_in: "gl_Position gl_FragColor gl_FragCoord gl_PointSize gl_VertexID texture2D textureCube texture radians degrees sin cos tan pow exp log sqrt inversesqrt abs sign floor ceil fract mod min max clamp mix step smoothstep length distance cross normalize reflect refract",
    },
    contains: [
      hljs.C_LINE_COMMENT_MODE,
      hljs.C_BLOCK_COMMENT_MODE,
      { className: "meta", begin: /^\s*#\w+.*$/ },
      { className: "number", begin: /\b\d+\.\d*(?:[eE][+-]?\d+)?\b|\b\.\d+\b|\b\d+\b/ },
      { className: "built_in", begin: /\bgl_\w+/ },
    ],
  };
}
