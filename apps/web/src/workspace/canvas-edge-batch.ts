/** React Flow 的单段三次曲线。其他 SVG 语法仍交给 Path2D。 */
export function parseEdgeCurve(data: string) {
  const match =
    /^M([-+.\deE]+),([-+.\deE]+) C([-+.\deE]+),([-+.\deE]+) ([-+.\deE]+),([-+.\deE]+) ([-+.\deE]+),([-+.\deE]+)$/.exec(
      data,
    );
  if (!match) return;
  const curve = match.slice(1).map(Number);
  if (curve.every(Number.isFinite)) return curve;
}

/** Use fewer curve segments at ordinary zoom and add detail as the user zooms in. */
export function getCanvasEdgeBatchSegmentCount(zoom: number) {
  if (!Number.isFinite(zoom) || zoom <= 0) return 48;
  return Math.min(192, Math.max(40, Math.ceil(40 * Math.sqrt(zoom))));
}

// 每条曲线作为一个实例。顶点按切线法向展开，端点附近加密采样，宽度以设备像素计。
const vertex = `#version 300 es
layout(location=0) in vec4 start;
layout(location=1) in vec4 end;
layout(location=2) in vec4 edgeColor;
layout(location=3) in float edgeHalfWidth;
uniform vec2 size;
uniform vec2 offset;
uniform float scale;
uniform float segments;
out float distanceToCenter;
out float vertexHalfWidth;
out vec4 vertexColor;
void main(){
  float u = float(gl_VertexID / 2) / segments;
  float t = smoothstep(0., 1., u);
  vec2 a = mix(start.xy, start.zw, t);
  vec2 b = mix(start.zw, end.xy, t);
  vec2 c = mix(end.xy, end.zw, t);
  vec2 p = mix(a, b, t);
  vec2 q = mix(b, c, t);
  vec2 dir = q - p;
  if (dot(dir,dir)<0.000001) dir=end.zw-start.xy;
  vec2 normal = normalize(vec2(-dir.y,dir.x));
  distanceToCenter = ((gl_VertexID % 2)==0 ? 1. : -1.) * (edgeHalfWidth + .5);
  vec2 xy = mix(p,q,t)*scale + offset + normal * distanceToCenter;
  gl_Position = vec4((xy/size*2.-1.) * vec2(1.,-1.), 0., 1.);
  vertexHalfWidth = edgeHalfWidth;
  vertexColor = edgeColor;
}`;
const fragment = `#version 300 es
precision highp float;
in float distanceToCenter;
in float vertexHalfWidth;
in vec4 vertexColor;
out vec4 pixel;
void main(){
  float alpha = vertexColor.a * clamp(vertexHalfWidth + .5 - abs(distanceToCenter), 0., min(1.,2.*vertexHalfWidth));
  pixel = vec4(vertexColor.rgb * alpha,alpha);
}`;

/** 合并相邻的密集实线，保留每条边自己的颜色和宽度。不支持 WebGL 时沿用二维描边。 */
export function createEdgeBatch() {
  const surface = new OffscreenCanvas(1, 1);
  const gl = surface.getContext('webgl2', { antialias: false, depth: false, stencil: false });
  if (!gl) return;
  const program = gl.createProgram();
  const buffer = gl.createBuffer();
  if (!program || !buffer) return;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) return;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  for (const [index, size, attributeOffset] of [
    [0, 4, 0],
    [1, 4, 16],
    [2, 4, 32],
    [3, 1, 48],
  ] as const) {
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, size, gl.FLOAT, false, 52, attributeOffset);
    gl.vertexAttribDivisor(index, 1);
  }
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const size = uniform('size'),
    offset = uniform('offset'),
    scale = uniform('scale');
  const segments = uniform('segments');
  const swatch = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
  if (!swatch) return;
  let lost = false;
  surface.addEventListener('webglcontextlost', () => {
    lost = true;
  });
  const colors = new Map<string, [number, number, number, number]>();
  let vertices = new Float32Array(0);
  return {
    draw(
      context: CanvasRenderingContext2D,
      curves: number[][],
      strokes: string[],
      widths: number[],
      x: number,
      y: number,
      zoom: number,
    ) {
      if (lost || gl.isContextLost()) return false;
      const canvas = context.canvas;
      if (surface.width !== canvas.width) surface.width = canvas.width;
      if (surface.height !== canvas.height) surface.height = canvas.height;
      if (gl.drawingBufferWidth !== canvas.width || gl.drawingBufferHeight !== canvas.height)
        return false;
      gl.viewport(0, 0, surface.width, surface.height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (vertices.length < curves.length * 13) vertices = new Float32Array(curves.length * 13);
      for (let i = 0; i < curves.length; i++) {
        const itemOffset = i * 13;
        vertices.set(curves[i]!, itemOffset);
        const stroke = strokes[i]!;
        let rgba = colors.get(stroke);
        if (!rgba) {
          swatch.clearRect(0, 0, 1, 1);
          swatch.fillStyle = stroke;
          swatch.fillRect(0, 0, 1, 1);
          const pixels = swatch.getImageData(0, 0, 1, 1).data;
          rgba = [pixels[0]! / 255, pixels[1]! / 255, pixels[2]! / 255, pixels[3]! / 255];
          colors.set(stroke, rgba);
        }
        vertices.set(rgba, itemOffset + 8);
        vertices[itemOffset + 12] = (widths[i]! * zoom) / 2;
      }
      gl.bufferData(gl.ARRAY_BUFFER, vertices.subarray(0, curves.length * 13), gl.DYNAMIC_DRAW);
      gl.uniform2f(size, surface.width, surface.height);
      gl.uniform2f(offset, x, y);
      gl.uniform1f(scale, zoom);
      const steps = getCanvasEdgeBatchSegmentCount(zoom);
      gl.uniform1f(segments, steps);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 2 * (steps + 1), curves.length);
      if (gl.isContextLost()) return false;
      context.save();
      context.resetTransform();
      context.drawImage(surface, 0, 0);
      context.restore();
      return true;
    },
    dispose() {
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      surface.width = surface.height = 1;
    },
  };
}
