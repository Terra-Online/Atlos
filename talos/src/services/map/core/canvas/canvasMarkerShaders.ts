import { HoverBlend } from './canvasHoverBlend';
import { ARROW_PAGE } from './canvasMarkerMasks';
import { STYLE_COLUMNS, STYLE_TEXELS } from './canvasMarkerMaterials';
import { ATLAS_SIZE, checkProgram, linkProgram } from './canvasWebGL';

const vertex = `#version 300 es
precision highp float;
invariant gl_Position;
layout(location=0) in vec2 anchor;
layout(location=1) in vec4 icon;
layout(location=2) in vec4 crop;
layout(location=3) in vec3 state;
uniform highp sampler2D styles;
uniform vec2 viewport, origin, exclude;
uniform float scale, spacing;
uniform bool prepass, clipped;
out vec2 local;
flat out vec4 tile, tint;
flat out vec3 back, front, label;
void main() {
  float id=float(gl_InstanceID)+state.z;
  vec2 center=anchor*scale-origin;
  if (id==exclude.x || id==exclude.y || (clipped && crop.x>=crop.z)) {
    gl_Position=vec4(2.,2.,2.,1.);return;
  }
  ivec2 pos=ivec2((int(state.x)%${STYLE_COLUMNS})*${STYLE_TEXELS},int(state.x)/${STYLE_COLUMNS});
  tint=texelFetch(styles,pos+ivec2(2,0),0);
  tint.x*=state.y;
  if(tint.x<=0.) {gl_Position=vec4(2.,2.,2.,1.);return;}
  vec2 corner=vec2(float(gl_VertexID&1),float((gl_VertexID>>1)&1));
  if (prepass) {
    // Keep the octagon inside the opaque disc, including a sampling gutter.
    if (icon.w<0. || tint.x<1.) {gl_Position=vec4(2.,2.,2.,1.);return;}
    int row=gl_VertexID>>1;
    bool outer=row==0||row==3;
    local=vec2((2.*corner.x-1.)*(outer?5.:12.),(row<2?-1.:1.)*(outer?12.:5.));
  } else {
    vec4 rect=texelFetch(styles,pos+ivec2(3,0),0);
    if (clipped) {rect.xy=max(rect.xy,crop.xy);rect.zw=min(rect.zw,crop.zw);}
    if (any(greaterThanEqual(rect.xy,rect.zw))) {gl_Position=vec4(2.,2.,2.,1.);return;}
    local=mix(rect.xy,rect.zw,corner);
    tile=icon;
    label=texelFetch(styles,pos+ivec2(4,0),0).xyz;
    back=texelFetch(styles,pos,0).xyz;
    front=texelFetch(styles,pos+ivec2(1,0),0).xyz;
  }
  vec2 point=center+local-vec2(0.,16.);
  gl_Position=vec4(point/viewport*vec2(2.,-2.)+vec2(-1.,1.),.99-id*spacing,1.);
}`;
const fragment = (animated: boolean) => `#version 300 es
${animated ? '#define ANIMATED' : ''}
precision highp float;
precision highp sampler2DArray;
in vec2 local;
flat in vec4 tile, tint;
flat in vec3 back, front, label;
uniform sampler2DArray atlas, images;
uniform highp sampler2D frames;
uniform float density;
uniform bool prepass;
out vec4 color;
vec4 layer(vec3 slot,vec2 pos) {
#ifdef ANIMATED
  if(slot.z<=${ARROW_PAGE}.0)return texture(frames,(slot.xy+pos*density)/vec2(textureSize(frames,0)));
#endif
  if(slot.z<0.)return vec4(0.);
  return texture(atlas,vec3((slot.xy+pos*density)/${ATLAS_SIZE}.0,slot.z));
}
vec4 iconAt(vec2 pos) {
  vec2 p=pos-vec2(0.,tile.w<0.?16.:0.);
  vec4 image=texture(images,vec3((tile.xy+p*density)/${ATLAS_SIZE}.0,tile.z));
  image.rgb=mix(image.rgb,vec3(dot(image.rgb,vec3(.2126,.7152,.0722))),tint.y);
  image.rgb=mix(image.rgb,vec3(image.a)-image.rgb,tint.z);
  return image*tint.w;
}
vec4 foreground(vec2 pos) {
#ifdef ANIMATED
  if(front.z==${ARROW_PAGE}.0&&pos.y<9.75)return vec4(0.);
#endif
  return layer(front,pos);
}
vec4 compose(vec4 c,vec4 image,vec4 fg) {
  // The base already includes the arrow over its background.
  return (1.-image.a)*c+(1.-fg.a)*image+image.a*fg;
}
void main() {
  if(prepass){color=vec4(0.);return;}
  vec4 c=layer(back,local);
  vec2 p=local-vec2(0.,tile.w<0.?16.:0.);
  if(max(abs(p.x),abs(p.y))<abs(tile.w)+.5/density) {
    vec4 image=iconAt(local),fg=foreground(local);
    if(image.a>0. && image.a<1. && c.a<1. && c.a>0. && fg.a==0. && tile.w>0.) {
      // Where two translucent edges meet, filter the composed texels.
      // Filtering each layer first leaves a fringe on high-contrast art.
      vec2 pixel=local*density-.5;
      vec2 f=fract(pixel);
      vec4 mixed=vec4(0.);
      for(int i=0;i<4;i++) {
        vec2 bit=vec2(float(i&1),float(i>>1)),weight=mix(1.-f,f,bit);
        vec2 pos=(floor(pixel)+.5+bit)/density;
        vec4 art=iconAt(pos);
        mixed+=(weight.x*weight.y)*(art+(1.-art.a)*layer(back,pos));
      }
      c=mixed;
    } else c=compose(c,image,fg);
  }
#ifdef ANIMATED
  if(label.z>=0.) {
    vec4 badge=layer(label,local);
    c=badge+(1.-badge.a)*c;
  }
#endif
  color=c*tint.x;
}`;

export type Uniforms = Record<string, WebGLUniformLocation | null>;
interface Program { program: WebGLProgram; uniforms?: Uniforms }

/**
 * The same canvas can switch filters, complete points and change cluster
 * layouts many times. Programs and hover targets outlive those order changes.
 * On dense stationary artwork the labels already belong to the two static
 * layers. Specialize that case to avoid extra per-fragment texture reads.
 */
export class MeshShaders {
  private animated: Program;
  private settled?: Program;
  readonly blend: HoverBlend;
  readonly depth: boolean;

  constructor(private gl: WebGL2RenderingContext, readonly ratio: number) {
    this.depth = !!gl.getParameter(gl.DEPTH_BITS);
    this.blend = new HoverBlend(gl, ratio);
    this.animated = { program: linkProgram(gl, vertex, fragment(true)) };
  }

  prepareSettled(): void {
    this.settled ??= { program: linkProgram(this.gl, vertex, fragment(false)) };
  }

  bind(settled: boolean): Uniforms {
    const gl = this.gl, shader = settled && this.settled ? this.settled : this.animated;
    if (shader.uniforms) {
      gl.useProgram(shader.program);
      return shader.uniforms;
    }
    const program = checkProgram(gl, shader.program);
    const uniforms: Uniforms = {};
    for (const name of ['scale', 'spacing', 'origin', 'viewport', 'exclude', 'prepass', 'clipped'])
      uniforms[name] = gl.getUniformLocation(program, name);
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, 'images'), 1);
    gl.uniform1i(gl.getUniformLocation(program, 'styles'), 2);
    if (shader === this.animated) gl.uniform1i(gl.getUniformLocation(program, 'frames'), 3);
    gl.uniform1f(gl.getUniformLocation(program, 'density'), this.ratio);
    shader.uniforms = uniforms;
    return uniforms;
  }

  dispose(): void {
    this.blend.dispose();
    this.gl.deleteProgram(this.animated.program);
    if (this.settled) this.gl.deleteProgram(this.settled.program);
  }
}
