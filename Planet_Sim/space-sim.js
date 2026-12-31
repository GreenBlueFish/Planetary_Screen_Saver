/* SpaceSim: a self-contained WebGL2 space simulation. No dependencies, no UI.
 *
 *   const sim = new SpaceSim(canvas, { scene: 'solar', cycle: true });
 *   sim.start();
 *
 * Load earth-map.js and planet-maps.js before this file for real planet maps.
 *
 * Options   scene    'solar' | 'threebody' | 'galaxies' | 'blackhole'
 *           cycle    move to the next scene when one finishes (default true)
 *           scenes   which scenes to cycle through (default all), e.g. ['solar', 'blackhole']
 *           fps      frame rate cap, 0 for none (default 30)
 *           power    'low-power' (default) or 'high-performance': which GPU to ask for
 *           maxScale highest device pixel ratio to render at (default 2)
 *           onLabel  (title, detail) => {}   text for an optional caption
 *           onScene  (name) => {}
 * Methods   start() stop() setScene(name) next() orbit(dx,dy) zoom(f) destroy()
 * Fields    paused, speed, cycle
 */
(function (root) {
'use strict';
const TAU = Math.PI * 2, RAD = Math.PI / 180;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const mix = (a, b, t) => a + (b - a) * t;
const ease = t => t * t * t * (t * (t * 6 - 15) + 10);
const rnd = (a = 1, b) => b === undefined ? Math.random() * a : a + Math.random() * (b - a);
const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(TAU * Math.random());
const wrap = a => a - TAU * Math.round(a / TAU);

/* ---------- shaders ---------- */
const HEAD = `#version 300 es
precision highp float;
`;
const NOISE = `
float h31(vec3 p){p=fract(p*vec3(.1031,.1030,.0973));p+=dot(p,p.yxz+33.33);return fract((p.x+p.y)*p.z);}
float ns(vec3 p){vec3 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
 return mix(mix(mix(h31(i),h31(i+vec3(1,0,0)),f.x),mix(h31(i+vec3(0,1,0)),h31(i+vec3(1,1,0)),f.x),f.y),
  mix(mix(h31(i+vec3(0,0,1)),h31(i+vec3(1,0,1)),f.x),mix(h31(i+vec3(0,1,1)),h31(i+vec3(1,1,1)),f.x),f.y),f.z);}
float fbm(vec3 p){float a=.5,s=0.;for(int i=0;i<5;i++){s+=a*ns(p);p=p*2.03+7.1;a*=.5;}return s;}
`;
const CAM = `
uniform mat4 view; uniform vec4 proj; // fx, fy, A, B
vec4 toClip(vec3 v){return vec4(v.x*proj.x,v.y*proj.y,proj.z*v.z+proj.w,-v.z);}
`;
const SH = {
  points: [HEAD + CAM + `
layout(location=0) in vec3 pos; layout(location=1) in float size; layout(location=2) in vec4 color;
uniform float H, sky; out vec4 c;
void main(){
  vec3 v=sky>.5?mat3(view)*pos*100.:(view*vec4(pos,1.)).xyz;
  gl_Position=toClip(v);
  float px=sky>.5?size*H/1000.:size*proj.y*H*.5/max(-v.z,.01);
  float lo=sky>.5?1.6:2.; c=color;
  if(px<lo){c.a*=max(px*px/(lo*lo),.12);px=lo;}
  gl_PointSize=min(px,400.);
}`, HEAD + `in vec4 c; out vec4 o;
void main(){vec2 q=gl_PointCoord*2.-1.;float d=dot(q,q);if(d>1.)discard;
 float f=exp(-d*4.5)-.011;o=vec4(c.rgb*c.a*max(f,0.),0.);}`],

  // each instance is one segment between two consecutive points of a buffer
  lines: [HEAD + CAM + `
layout(location=0) in vec3 a; layout(location=1) in vec4 ca;
layout(location=2) in vec3 b; layout(location=3) in vec4 cb;
uniform vec2 res; uniform float width; out vec4 c; out float s;
void main(){
  vec2 q=vec2(float(gl_VertexID&1),float(gl_VertexID>>1)*2.-1.);
  vec3 va=(view*vec4(a,1.)).xyz, vb=(view*vec4(b,1.)).xyz; float n=-.06;
  if(va.z>n&&vb.z>n||ca.a+cb.a<=0.){gl_Position=vec4(2,2,2,1);return;}
  if(va.z>n)va=mix(vb,va,(n-vb.z)/(va.z-vb.z)); if(vb.z>n)vb=mix(va,vb,(n-va.z)/(vb.z-va.z));
  vec4 pa=toClip(va),pb=toClip(vb);
  vec2 d=(pb.xy/pb.w-pa.xy/pa.w)*res; d=length(d)>1e-5?normalize(d):vec2(1,0);
  vec4 p=q.x<.5?pa:pb; p.xy+=vec2(-d.y,d.x)*q.y*width/res*p.w;
  gl_Position=p; c=q.x<.5?ca:cb; s=q.y;
}`, HEAD + `in vec4 c; in float s; out vec4 o;
void main(){float f=1.-s*s;o=vec4(c.rgb*c.a*f*f,0.);}`],

  body: [HEAD + CAM + `
uniform vec3 center; uniform float R; out vec3 v;
void main(){vec2 q=vec2(float(gl_VertexID&1),float(gl_VertexID>>1))*2.-1.;
 vec3 c=(view*vec4(center,1.)).xyz, f=normalize(-c), r=normalize(cross(vec3(0,1,0),f)), u=cross(f,r);
 v=c+(r*q.x+u*q.y)*R*1.35; gl_Position=toClip(v);}`,
  HEAD + CAM + NOISE + `
uniform vec3 center,light,c1,c2,c3,atmo; uniform float R,time,seed,ring; uniform int kind; uniform mat3 loc; uniform sampler2D day0,night0; uniform float mapped;
in vec3 v; out vec4 o;
void main(){
  vec3 c=(view*vec4(center,1.)).xyz, d=normalize(v); float t=dot(c,d);
  float h=length(c-d*t)/R, w=fwidth(h);
  float cov=1.-smoothstep(1.-w,1.+w*.5,h);
  vec3 nv=normalize(d*(t-R*sqrt(max(1.-h*h,0.)))-c);
  mat3 iv=transpose(mat3(view)); vec3 n=iv*nv, L=normalize(light-center), V=-(iv*d);
  float mu=max(dot(n,V),0.), nl=dot(n,L), day=smoothstep(-.06,.35,nl)*max(nl,.0)+.012;
  vec3 p=loc*n, col, em=vec3(0);
  vec2 uv=vec2(0); // longitude grows eastward from local +x toward -z; pick the seam-free form
  { float ua=atan(-p.z,p.x)/6.2831853+.5, ub=fract(ua+.5)-.5; uv=vec2(fwidth(ua)<=fwidth(ub)+1e-4?ua:ub,.5-asin(clamp(p.y,-1.,1.))/3.14159265); }
  if(kind==0){
    float g=fbm(p*9.+vec3(0,time*.05,seed))*.6+fbm(p*28.-time*.04)*.4;
    col=mix(c2,c1,smoothstep(.25,.7,g))*(.55+.75*mu); o=vec4(col*cov,cov);
    float gl=max(1.35-h,0.)/.35; o.rgb+=c2*pow(gl,3.)*.35*(1.-cov);
    gl_FragDepth=cov>.5?.5*((proj.z*(d.z*t)+proj.w)/-(d.z*t))+.5:1.; if(o.a<.01&&h>1.34)discard; return;
  } else if(mapped>.5&&kind<3){
    col=pow(texture(day0,uv).rgb,vec3(1.75))*1.12;
  } else if(kind==1){
    float f=fbm(p*3.2+seed), g=fbm(p*11.+seed*2.);
    col=mix(c1,c2,smoothstep(.35,.62,f)); col=mix(col,c3,smoothstep(.52,.72,g)*.55); col*=.7+.6*g;
    if(ring<-.5) col=mix(col,vec3(.95),smoothstep(.93,.96,abs(p.y)+.05*g));
  } else if(kind==2){
    float tb=fbm(vec3(p.xz*3.,p.y*7.)+seed+vec3(time*.01,0,0))-.5;
    float y=p.y+tb*.055, b=ns(vec3(y*13.,seed,1.))*.65+ns(vec3(y*34.,seed,5.))*.35;
    col=mix(c1,c2,smoothstep(.3,.65,b)); col=mix(col,c3,smoothstep(.6,.85,ns(vec3(y*8.,seed,9.)))*.8);
    col*=.88+.35*fbm(vec3(p.x*9.,y*42.,p.z*9.)+seed);
    if(ring<-.5){vec2 q=vec2(atan(p.z,p.x)-.6,p.y+.36)/vec2(.27,.12);float s=dot(q,q);
      col=mix(col,vec3(.74,.30,.17)*(.85+.3*sin(s*9.+tb*6.)),1.-smoothstep(.65,1.1,s));}
  } else {
    float f=fbm(p*2.1+seed), g=fbm(p*8.+seed);
    float land=smoothstep(.50,.53,f+.12*(g-.5)), ice=smoothstep(.80,.88,abs(p.y)+.12*(g-.5));
    vec3 ln=mix(vec3(.09,.19,.06),vec3(.42,.33,.18),smoothstep(.4,.62,g+.25*(.5-abs(p.y))));
    col=mix(vec3(.012,.05,.15),ln,land); col=mix(col,vec3(.85,.9,.95),ice);
    float lights=land*(1.-ice)*smoothstep(.56,.74,ns(p*34.));
    if(mapped>.5){
      vec3 m=texture(day0,uv).rgb; land=1.-smoothstep(.0,.05,m.b-max(m.r,m.g)*1.02); col=pow(m,vec3(1.55))*1.5+vec3(.004,.012,.03);
      ice=smoothstep(.985,.996,p.y+.012*(g-.5)); col=mix(col,vec3(.85,.9,.95),ice); lights=texture(night0,uv).r*1.6;
    }
    float sp=pow(max(dot(n,normalize(L+V)),0.),240.)*.6*(1.-land)*(1.-ice);
    float cl=smoothstep(.56,.8,fbm(p*vec3(3.2,5.,3.2)+vec3(time*.012,0,seed)+.7*fbm(p*4.)));
    em=vec3(1.,.62,.25)*lights*smoothstep(.08,-.15,nl)*.6*(1.-cl);
    col=mix(col,vec3(.92),cl*.8)+sp*.7*(1.-cl);
  }
  if(ring>.5){ // shadow the rings cast on the planet
    vec3 l=loc*L; float k=-p.y/(abs(l.y)<1e-3?1e-3:l.y);
    if(k>0.){float r=length((p+l*k).xz); day*=1.-.75*smoothstep(1.24,1.5,r)*(1.-smoothstep(2.2,2.28,r))*(1.-.8*smoothstep(.03,.0,abs(r-1.99)));}
  }
  col=(mapped>.5&&kind<3?col:pow(col,vec3(1.35)))*day*1.25+em+atmo*pow(1.-mu,3.)*smoothstep(-.2,.6,nl)*1.3;
  o=vec4(col*cov,cov);
  vec3 lim=normalize(iv*(d*t-c));
  o.rgb+=atmo*exp(-max(h-1.,0.)*22.)*smoothstep(-.25,.7,dot(lim,L))*(1.-cov)*.9*smoothstep(1.35,1.2,h);
  if(max(o.a,max(o.r,max(o.g,o.b)))<.004)discard;
  float z=d.z*(t-R*sqrt(max(1.-h*h,0.))); gl_FragDepth=cov>.5?.5*((proj.z*z+proj.w)/-z)+.5:1.; // glow must not hide what is behind it
}`],

  ring: [HEAD + CAM + `
uniform vec3 center; uniform float R; uniform mat3 loc; out vec3 w; out vec2 q;
void main(){q=(vec2(float(gl_VertexID&1),float(gl_VertexID>>1))*2.-1.)*2.4;
 w=transpose(loc)*vec3(q.x,0,q.y)*R; gl_Position=toClip((view*vec4(center+w,1.)).xyz);}`,
  HEAD + NOISE + `
uniform vec3 center,light; uniform float R; in vec3 w; in vec2 q; out vec4 o;
void main(){float r=length(q); if(r<1.22||r>2.3)discard;
 float a=smoothstep(1.23,1.28,r)*.22+smoothstep(1.5,1.55,r)*.62;
 a*=1.-.93*smoothstep(1.93,1.95,r)*(1.-smoothstep(2.02,2.04,r)); a*=mix(1.,.72,smoothstep(2.02,2.04,r));
 a*=1.-.8*smoothstep(.012,.0,abs(r-2.21)); a*=1.-smoothstep(2.25,2.28,r);
 float g=ns(vec3(r*46.,1.,2.))*.6+ns(vec3(r*150.,4.,2.))*.4; a*=.55+.75*g;
 vec3 L=normalize(light-center), p=w/R; float t=dot(p,L), d=length(p-L*t);
 float sh=t<0.?smoothstep(.97,1.05,d):1.;
 vec3 c=mix(vec3(.72,.60,.44),vec3(.96,.87,.70),g)*(.03+.97*sh); a=clamp(a,0.,.95); o=vec4(c*a,a);}`],

  hole: [HEAD + `out vec2 q; void main(){q=vec2(float(gl_VertexID&1),float(gl_VertexID>>1))*4.-1.;gl_Position=vec4(q,0,1);}`,
  HEAD + NOISE + `
uniform vec3 eye; uniform mat3 basis; uniform vec2 fov; uniform float time; in vec2 q; out vec4 o;
vec3 sky(vec3 d){vec3 c=vec3(0);
 for(int k=0;k<2;k++){float s=k==0?55.:120.;vec3 g=d*s,i=floor(g);float r=h31(i+float(k)*17.);
  if(r>.965){vec3 f=fract(g)-.5-.5*(vec3(h31(i+1.3),h31(i+2.7),h31(i+4.1))-.5);
   float m=exp(-dot(f,f)*(k==0?90.:45.)); float b=pow(h31(i+9.),5.)*5.+.35; c+=mix(vec3(1.,.72,.5),vec3(.6,.78,1.),h31(i+5.))*m*b;}}
 float e=dot(d,normalize(vec3(.35,.8,.45))); float n=fbm(d*3.+2.);
 c+=(vec3(.022,.02,.034)*n+vec3(.03,.017,.01)*pow(n,3.)*4.)*exp(-e*e*9.); return c;}
float swirl(float r,float a,float t){float w=5.5*pow(r,-1.5);float ph=a+w*t; // rotates with the gas
 return fbm(vec3(cos(ph)*r*1.1,sin(ph)*r*1.1,r*2.3))*.65+ns(vec3(cos(ph)*2.,sin(ph)*2.,r*7.))*.35;}
vec4 disc(vec3 p,vec3 v){float r=length(p.xz); if(r<2.6||r>12.)return vec4(0);
 float a=atan(p.z,p.x),T=14.,f=fract(time/T),g=fract(time/T+.5);
 float n=mix(swirl(r,a,(f-.5)*T),swirl(r,a+2.,(g-.5)*T),abs(f*2.-1.));
 float x=(r-2.6)/9.4, dens=smoothstep(0.,.05,x)*pow(1.-x,1.6)*smoothstep(.22,.72,n+.18*(1.-x));
 float beta=sqrt(.5/(r-1.)); vec3 dir=normalize(vec3(p.z,0,-p.x));
 float sh=sqrt(max(1.-1.5/r,.02))/(1.+beta*dot(dir,v)); // Doppler and gravitational shift
 float te=pow(2.6/r,.75)*sh; vec3 c=vec3(1.,.16+.5*te,.015+.55*te*te);
 return vec4(c*pow(sh,3.)*(.12+2.9*pow(2.6/r,1.9)),1.)*dens*vec4(vec3(1),.86);}
void main(){
 vec3 v=normalize(basis*vec3(q*fov,-1.)),p=eye; vec3 hv=cross(p,v); float h2=dot(hv,hv); vec3 c=vec3(0); float a=1.; bool gone=false;
 p+=v*(ns(vec3(gl_FragCoord.xy*3.1,time*9.))*.12);
 for(int i=0;i<190;i++){
  float r2=dot(p,p),r=sqrt(r2); if(r<1.){gone=true;break;} if(r>34.&&dot(p,v)>0.)break; if(a<.02)break;
  float s=clamp((r-.85)*.13,.025,1.4); vec3 o1=p; v+=-1.5*h2*p/(r2*r2*r)*s; p+=v*s;
  if(o1.y*p.y<0.){float k=o1.y/(o1.y-p.y);vec4 e=disc(mix(o1,p,k),normalize(v));c+=a*e.rgb;a*=1.-e.a;}
 }
 if(!gone)c+=a*sky(normalize(v)); o=vec4(c,1);
}`],

  down: ['', HEAD + `uniform sampler2D tex; uniform vec2 px; in vec2 uv; out vec4 o;
void main(){vec2 d=px*.5;o=min((texture(tex,uv+d)+texture(tex,uv-d)+texture(tex,uv+vec2(d.x,-d.y))+texture(tex,uv+vec2(-d.x,d.y)))*.25,vec4(40));}`],
  up: ['', HEAD + `uniform sampler2D tex; uniform vec2 px; in vec2 uv; out vec4 o;
void main(){vec4 s=texture(tex,uv)*4.;for(int i=-1;i<2;i++)for(int j=-1;j<2;j++){if(i==0&&j==0)continue;s+=texture(tex,uv+vec2(i,j)*px)*(i*j==0?2.:1.);}o=s/16.;}`],
  final: ['', HEAD + `uniform sampler2D tex,glow; uniform float fade,time,bloom; in vec2 uv; out vec4 o;
void main(){vec3 c=texture(tex,uv).rgb+texture(glow,uv).rgb*bloom; vec2 q=uv-.5; c*=1.-dot(q,q)*.55;
 c=c*(1.+c*.12)/(1.+c*.82); c=pow(max(c*fade,0.),vec3(1./2.2));
 float n=fract(sin(dot(gl_FragCoord.xy+fract(time)*61.,vec2(12.9898,78.233)))*43758.5453); o=vec4(c+(n-.5)/200.,1);}`]
};
const QUAD = HEAD + `out vec2 uv;void main(){uv=vec2(float(gl_VertexID&1),float(gl_VertexID>>1))*2.;gl_Position=vec4(uv*2.-1.,0,1);}`;

/* ---------- renderer ---------- */
class Renderer {
  constructor(canvas, power) {
    const gl = this.gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: power });
    if (!gl) throw new Error('WebGL2 is not available');
    this.canvas = canvas;
    this.hdr = !!gl.getExtension('EXT_color_buffer_float') || !!gl.getExtension('EXT_color_buffer_half_float');
    this.p = {};
    for (const k in SH) this.p[k] = this.program(SH[k][0] || QUAD, SH[k][1], k);
    this.empty = gl.createVertexArray();
    this.lineBuf = this.lineVao(); this.rt = null;
    this.makeStars(); this.maps = {};
    const E = root.SPACE_EARTH; this.loadMaps({ ...root.SPACE_PLANETS, ...(E && { earth: E.day, night: E.night }) });
  }
  loadMaps(list) { // any body without a map falls back to an invented surface
    const gl = this.gl;
    for (const name in list) { const im = new Image(); im.onload = () => {
      if (gl.isContextLost()) return; const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, im); gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); this.maps[name] = t; }; im.src = list[name]; }
  }
  program(vs, fs, name) {
    const gl = this.gl, p = gl.createProgram();
    for (const [t, s] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const sh = gl.createShader(t); gl.shaderSource(sh, s); gl.compileShader(sh); gl.attachShader(p, sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(name + ': ' + gl.getShaderInfoLog(sh));
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(name + ': ' + gl.getProgramInfoLog(p));
    const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
    for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); u[a.name] = gl.getUniformLocation(p, a.name); }
    return { p, u };
  }
  target(w, h, depth) {
    const gl = this.gl, tex = gl.createTexture(), fb = gl.createFramebuffer(); let rb = null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (this.hdr) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (depth) {
      rb = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
    }
    return { tex, fb, rb, w, h };
  }
  resize(w, h) {
    if (this.rt && this.rt[0].w === w && this.rt[0].h === h) return;
    const gl = this.gl;
    for (const t of this.rt || []) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); if (t.rb) gl.deleteRenderbuffer(t.rb); }
    this.rt = [this.target(w, h, true)];
    for (let i = 0; i < 6 && Math.min(w, h) > 8; i++) { w = Math.max(1, w >> 1); h = Math.max(1, h >> 1); this.rt.push(this.target(w, h)); }
  }
  use(name, cam) {
    const gl = this.gl, { p, u } = this.p[name]; gl.useProgram(p);
    if (cam && u.view) { gl.uniformMatrix4fv(u.view, false, cam.view); gl.uniform4fv(u.proj, cam.proj); }
    return u;
  }
  begin() {
    const gl = this.gl, t = this.rt[0];
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb); gl.viewport(0, 0, t.w, t.h);
    gl.depthMask(true); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
  }
  end(fade, time, bloom) {
    const gl = this.gl, rt = this.rt; gl.bindVertexArray(this.empty); gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.activeTexture(gl.TEXTURE0);
    const pass = (u, from, to) => { gl.bindFramebuffer(gl.FRAMEBUFFER, to.fb); gl.viewport(0, 0, to.w, to.h); gl.bindTexture(gl.TEXTURE_2D, from.tex); gl.uniform1i(u.tex, 0); gl.uniform2f(u.px, 1 / from.w, 1 / from.h); gl.drawArrays(gl.TRIANGLES, 0, 3); };
    let u = this.use('down'); for (let i = 1; i < rt.length; i++) pass(u, rt[i - 1], rt[i]);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    u = this.use('up'); for (let i = rt.length - 1; i > 1; i--) pass(u, rt[i], rt[i - 1]);
    gl.disable(gl.BLEND); u = this.use('final');
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.bindTexture(gl.TEXTURE_2D, rt[0].tex); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rt[1].tex); gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(u.tex, 0); gl.uniform1i(u.glow, 1); gl.uniform1f(u.fade, fade); gl.uniform1f(u.time, time % 100); gl.uniform1f(u.bloom, bloom);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  // pos: xyz per point (changes every frame); look: size,r,g,b,a per point (static unless re-uploaded)
  cloud(n, look) {
    const gl = this.gl, vao = gl.createVertexArray(), a = gl.createBuffer(), b = gl.createBuffer(), pos = new Float32Array(n * 3);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, a); gl.bufferData(gl.ARRAY_BUFFER, pos, gl.DYNAMIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, look, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 20, 0); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 20, 4);
    gl.bindVertexArray(null); return { n, vao, a, b, pos, look };
  }
  freeCloud(c) { const gl = this.gl; gl.deleteVertexArray(c.vao); gl.deleteBuffer(c.a); gl.deleteBuffer(c.b); }
  drawCloud(cam, c, look, sky) {
    const gl = this.gl, u = this.use('points', cam); gl.bindVertexArray(c.vao);
    if (!sky) { gl.bindBuffer(gl.ARRAY_BUFFER, c.a); gl.bufferSubData(gl.ARRAY_BUFFER, 0, c.pos); }
    if (look) { gl.bindBuffer(gl.ARRAY_BUFFER, c.b); gl.bufferSubData(gl.ARRAY_BUFFER, 0, c.look); }
    gl.uniform1f(u.H, this.rt[0].h); gl.uniform1f(u.sky, sky ? 1 : 0); gl.depthMask(false); gl.drawArrays(gl.POINTS, 0, c.n); gl.depthMask(true);
  }
  lineVao() {
    const gl = this.gl, vao = gl.createVertexArray(), b = gl.createBuffer(); gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, b);
    [[0, 3, 0], [1, 4, 12], [2, 3, 28], [3, 4, 40]].forEach(([i, n, o]) => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, 28, o); gl.vertexAttribDivisor(i, 1); });
    gl.bindVertexArray(null); return { vao, b };
  }
  drawLines(cam, L, width) {
    if (L.n < 2) return; const gl = this.gl, u = this.use('lines', cam), t = this.rt[0]; gl.bindVertexArray(this.lineBuf.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuf.b); gl.bufferData(gl.ARRAY_BUFFER, L.d.subarray(0, L.n * 7), gl.STREAM_DRAW);
    gl.uniform2f(u.res, t.w, t.h); gl.uniform1f(u.width, Math.max(1.5, width * t.h / 1000) * 1.6); gl.depthMask(false);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, L.n - 1); gl.depthMask(true);
  }
  drawBody(cam, b, light, time) {
    const gl = this.gl, u = this.use('body', cam); gl.bindVertexArray(this.empty);
    gl.uniform3fv(u.center, b.pos); gl.uniform1f(u.R, b.R); gl.uniform3fv(u.light, light); gl.uniform1i(u.kind, b.kind);
    gl.uniform3fv(u.c1, b.c1); gl.uniform3fv(u.c2, b.c2); gl.uniform3fv(u.c3, b.c3 || b.c1); gl.uniform3fv(u.atmo, b.atmo || [0, 0, 0]);
    gl.uniform1f(u.time, time); gl.uniform1f(u.seed, b.seed || 0); gl.uniform1f(u.ring, b.ring || 0); gl.uniformMatrix3fv(u.loc, false, frame(b.tilt || 0, b.spin || 0));
    const M = this.maps, map = b.map && M[b.map] && (b.kind !== 3 || M.night); gl.uniform1f(u.mapped, map ? 1 : 0); gl.uniform1i(u.day0, 0); gl.uniform1i(u.night0, 1);
    [0, 1].forEach(i => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, map ? [M[b.map], M.night || null][i] : null); }); gl.activeTexture(gl.TEXTURE0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  drawRing(cam, b, light) {
    const gl = this.gl, u = this.use('ring', cam); gl.bindVertexArray(this.empty);
    gl.uniform3fv(u.center, b.pos); gl.uniform1f(u.R, b.R); gl.uniform3fv(u.light, light); gl.uniformMatrix3fv(u.loc, false, frame(b.tilt, 0));
    gl.depthMask(false); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); gl.depthMask(true);
  }
  makeStars() {
    const n = 6500, look = new Float32Array(n * 5), P = new Float32Array(n * 3);
    const up = [.35, .8, .49];
    for (let i = 0; i < n; i++) {
      let x, y, z, l, k = 0; do { x = gauss(); y = gauss(); z = gauss(); l = Math.hypot(x, y, z); x /= l; y /= l; z /= l; k = x * up[0] + y * up[1] + z * up[2]; } while (i > n * .35 && Math.random() > Math.exp(-k * k * 14));
      P.set([x, y, z], i * 3); const m = Math.pow(Math.random(), 7), t = Math.random();
      look.set([1.7 + m * 5, mix(1, .62, t), mix(.76, .8, t), mix(.55, 1, t), .16 + m * 1.6 + rnd(.12)], i * 5);
    }
    const c = this.stars = this.cloud(n, look); c.pos.set(P); const gl = this.gl; gl.bindBuffer(gl.ARRAY_BUFFER, c.a); gl.bufferSubData(gl.ARRAY_BUFFER, 0, P);
  }
}
// world to local rotation, column-major: tilt about z, then spin about the pole
function frame(tilt, spin) { const a = Math.cos(tilt), b = Math.sin(tilt), c = Math.cos(spin), s = Math.sin(spin); return [c * a, -b, s * a, c * b, a, s * b, -s, 0, c]; }

class Lines {
  constructor(max) { this.d = new Float32Array(max * 7); this.n = 0; this.open = false; }
  clear() { this.n = 0; this.open = false; }
  put(x, y, z, r, g, b, a) { const d = this.d; let i = this.n++ * 7; if (i + 7 > d.length) { this.n--; return; } d[i++] = x; d[i++] = y; d[i++] = z; d[i++] = r; d[i++] = g; d[i++] = b; d[i] = a; }
  add(x, y, z, r, g, b, a) { if (!this.open) { this.put(x, y, z, r, g, b, 0); this.open = true; } this.put(x, y, z, r, g, b, a); }
  cut() { if (this.n && this.open) { const o = (this.n - 1) * 7, d = this.d; this.put(d[o], d[o + 1], d[o + 2], 0, 0, 0, 0); } this.open = false; }
}
function camera(target, yaw, pitch, dist, aspect, fovy = 42) {
  const cp = Math.cos(pitch), f = [cp * Math.sin(yaw), Math.sin(pitch), cp * Math.cos(yaw)], r = [Math.cos(yaw), 0, -Math.sin(yaw)];
  const u = [f[1] * r[2] - f[2] * r[1], f[2] * r[0] - f[0] * r[2], f[0] * r[1] - f[1] * r[0]], e = [0, 1, 2].map(i => target[i] + f[i] * dist), dot = v => -(v[0] * e[0] + v[1] * e[1] + v[2] * e[2]);
  let fy = 1 / Math.tan(fovy * RAD / 2); if (aspect < 1.2) fy *= Math.max(aspect / 1.2, .45);
  const n = .05, F = 3000;
  return { eye: e, basis: [...r, ...u, ...f], fov: [aspect / fy, 1 / fy], proj: [fy / aspect, fy, -(F + n) / (F - n), -2 * F * n / (F - n)], view: [r[0], u[0], f[0], 0, r[1], u[1], f[1], 0, r[2], u[2], f[2], 0, dot(r), dot(u), dot(f), 1] };
}

/* ---------- scene: solar system ---------- */
// JPL mean elements at J2000: a (au), e, i, L, long. of perihelion, node (deg), dL (deg per century)
const PLANETS = [
  { name: 'Mercury', map: 'mercury', el: [.38709927, .20563593, 7.00497902, 252.2503235, 77.45779628, 48.33076593, 149472.67411175], R: .34, kind: 1, c1: [.36, .32, .29], c2: [.55, .50, .45], c3: [.2, .18, .17], seed: 3, tilt: 0, line: [.62, .56, .5] },
  { name: 'Venus', el: [.72333566, .00677672, 3.39467605, 181.9790995, 131.60246718, 76.67984255, 58517.81538729], R: .56, kind: 2, c1: [.86, .72, .46], c2: [.93, .82, .6], c3: [.8, .62, .36], atmo: [.5, .38, .16], seed: 11, tilt: .05, line: [.95, .75, .42] },
  { name: 'Earth', map: 'earth', el: [1.00000261, .01671123, 0, 100.46457166, 102.93768193, 0, 35999.37244981], R: .6, kind: 3, c1: [0, 0, 0], c2: [0, 0, 0], atmo: [.18, .42, 1], seed: 5.3, tilt: .41, line: [.3, .6, 1] },
  { name: 'Mars', map: 'mars', el: [1.52371034, .0933941, 1.84969142, -4.55343205, -23.94362959, 49.55953891, 19140.30268499], R: .44, kind: 1, ring: -1, c1: [.62, .27, .12], c2: [.78, .42, .22], c3: [.3, .13, .08], atmo: [.32, .14, .07], seed: 8, tilt: .44, line: [1, .42, .22] },
  { name: 'Jupiter', map: 'jupiter', el: [5.202887, .04838624, 1.30439695, 34.39644051, 14.72847983, 100.47390909, 3034.74612775], R: 1.75, kind: 2, ring: -1, c1: [.86, .78, .66], c2: [.62, .42, .27], c3: [.93, .88, .8], atmo: [.16, .11, .07], seed: 2, tilt: .055, line: [.9, .66, .45] },
  { name: 'Saturn', map: 'saturn', el: [9.53667594, .05386179, 2.48599187, 49.95424423, 92.59887831, 113.66242448, 1222.49362201], R: 1.4, kind: 2, ring: 1, c1: [.86, .74, .5], c2: [.74, .6, .38], c3: [.92, .83, .62], atmo: [.13, .1, .05], seed: 21, tilt: .466, line: [.95, .8, .5] },
  { name: 'Uranus', map: 'uranus', el: [19.18916464, .04725744, .77263783, 313.23810451, 170.9542763, 74.01692503, 428.48202785], R: .95, kind: 2, c1: [.52, .8, .84], c2: [.56, .83, .86], c3: [.6, .86, .88], atmo: [.12, .3, .34], seed: 31, tilt: 1.7, line: [.45, .85, .9] },
  { name: 'Neptune', map: 'neptune', el: [30.06992276, .00859048, 1.77004347, -55.12002969, 44.96476227, 131.78422574, 218.45945325], R: .93, kind: 2, c1: [.16, .32, .78], c2: [.2, .4, .86], c3: [.36, .56, .95], atmo: [.08, .2, .6], seed: 41, tilt: .49, line: [.26, .42, 1] }
];
const MOONS = [['Earth', 1.5, .15, 27.3, [.5, .5, .5]], ['Jupiter', 2.7, .13, 1.77, [.85, .75, .35]], ['Jupiter', 3.5, .11, 3.55, [.8, .76, .7]], ['Jupiter', 4.5, .17, 7.15, [.55, .5, .44]], ['Jupiter', 5.9, .15, 16.7, [.4, .36, .33]], ['Saturn', 4.6, .17, 15.9, [.85, .6, .28]]];
const SCALE = 10; // drawn distance = 10 * sqrt(au), so the inner planets are not lost next to Neptune
function solveKepler(M, e) { M = wrap(M); let E = M + e * Math.sin(M); for (let i = 0; i < 12; i++) { const d = (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E)); E -= d; if (Math.abs(d) < 1e-9) break; } return E; }
function orbit(el) { // rotation terms, precomputed
  const [a, e, i, , pi, om] = el, w = (pi - om) * RAD, O = om * RAD, I = i * RAD, cw = Math.cos(w), sw = Math.sin(w), cO = Math.cos(O), sO = Math.sin(O), cI = Math.cos(I), sI = Math.sin(I);
  return { a, e, b: a * Math.sqrt(1 - e * e), m: [cw * cO - sw * sO * cI, -sw * cO - cw * sO * cI, cw * sO + sw * cO * cI, -sw * sO + cw * cO * cI, sw * sI, cw * sI] };
}
function onOrbit(o, E, out) {
  const x = o.a * (Math.cos(E) - o.e), y = o.b * Math.sin(E), m = o.m, X = m[0] * x + m[1] * y, Y = m[2] * x + m[3] * y, Z = m[4] * x + m[5] * y;
  const k = SCALE / Math.sqrt(Math.sqrt(X * X + Y * Y + Z * Z)); out[0] = X * k; out[1] = Z * k; out[2] = -Y * k; return out;
}
/* ---------- rockets ---------- */
// Flights between planets are real Kepler arcs: Lambert's problem is solved between the planets' actual positions
// for the launch and arrival dates. Slingshots chain two arcs whose speeds relative to the flyby planet match.
// Earth-Moon hops are drawn by eye, because the Moon is drawn far closer than it really is.
const MU = 2.959122083e-4, KMS = 1731.4568; // Sun's gravity in au^3/day^2, and au/day in km/s
const FLYBY = { Venus: [324859, 6350], Mars: [42828, 3700], Jupiter: [126686534, 200000], Saturn: [37931187, 130000] }; // km^3/s^2, closest safe pass in km
const SITES = [[28.5, -80.6], [28.5, -80.6], [45.9, 63.3], [5.2, -52.8], [41, 100.3], [13.7, 80.2], [30.4, 131], [34.7, -120.6], [19.6, 110.9]]; // Florida, Baikonur, Kourou, Jiuquan, Sriharikota, Tanegashima, Vandenberg, Wenchang
const V = { sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], add: (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k], dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], len: a => Math.hypot(a[0], a[1], a[2]), cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], unit: a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; } };
const stC = z => z > 1e-4 ? (1 - Math.cos(Math.sqrt(z))) / z : z < -1e-4 ? (Math.cosh(Math.sqrt(-z)) - 1) / -z : .5 - z / 24;
const stS = z => { if (z > 1e-4) { const s = Math.sqrt(z); return (s - Math.sin(s)) / (s * s * s); } if (z < -1e-4) { const s = Math.sqrt(-z); return (Math.sinh(s) - s) / (s * s * s); } return 1 / 6 - z / 120; };
function lambert(r1, r2, T) { // velocities at both ends of the prograde arc from r1 to r2 in T days
  const a = V.len(r1), b = V.len(r2), c = V.cross(r1, r2); let th = Math.acos(clamp(V.dot(r1, r2) / (a * b), -1, 1)); if (c[2] < 0) th = TAU - th;
  const A = Math.sin(th) * Math.sqrt(a * b / (1 - Math.cos(th))); if (!(Math.abs(A) > 1e-6)) return null;
  const Y = z => a + b + A * (z * stS(z) - 1) / Math.sqrt(stC(z)); let lo = -40, hi = 39.4, y = 0;
  for (let i = 0; i < 46; i++) { const z = (lo + hi) / 2; y = Y(z); const t = y > 0 ? (Math.pow(y / stC(z), 1.5) * stS(z) + A * Math.sqrt(y)) / Math.sqrt(MU) : -1; if (t < T) lo = z; else hi = z; }
  if (!(y > 0) || hi > 39.39) return null; const f = 1 - y / a, g = A * Math.sqrt(y / MU), gd = 1 - y / b;
  return [r2.map((x, i) => (x - f * r1[i]) / g), r2.map((x, i) => (gd * x - r1[i]) / g)];
}
function propagate(r0, v0, t) { // position after t days on a Kepler orbit
  const r = V.len(r0), vr = V.dot(r0, v0) / r, al = 2 / r - V.dot(v0, v0) / MU, q = Math.sqrt(MU); let x = q * Math.abs(al) * t;
  for (let i = 0; i < 40; i++) { const z = al * x * x, C = stC(z), S = stS(z), F = r * vr / q * x * x * C + (1 - al * r) * x * x * x * S + r * x - q * t, D = r * vr / q * x * (1 - z * S) + (1 - al * r) * x * x * C + r, d = F / D; x -= d; if (Math.abs(d) < 1e-8) break; }
  const z = al * x * x, f = 1 - x * x / r * stC(z), g = t - x * x * x * stS(z) / q; return [f * r0[0] + g * v0[0], f * r0[1] + g * v0[1], f * r0[2] + g * v0[2]];
}
function helio(p, jd) { // planet position in au, ecliptic frame
  const el = p.el, o = p.o, E = solveKepler((el[3] + el[6] * (jd - 2451545) / 36525 - el[4]) * RAD, el[1]), x = o.a * (Math.cos(E) - o.e), y = o.b * Math.sin(E), m = o.m; return [m[0] * x + m[1] * y, m[2] * x + m[3] * y, m[4] * x + m[5] * y];
}
const helioV = (p, jd) => V.sub(helio(p, jd + .5), helio(p, jd - .5));
const toDraw = a => { const k = SCALE / Math.sqrt(V.len(a)); return [a[0] * k, a[2] * k, -a[1] * k]; };
function planMission(ps, t0, limit) { // ps: 2 planets for a direct flight, 3 for a slingshot past the middle one
  const [A, B, C] = ps, dv = (v, p, t) => V.len(V.sub(v, helioV(p, t))) * KMS, span = (a, b) => { const x = (a.el[0] + b.el[0]) / 2, h = Math.PI * Math.sqrt(x * x * x / MU); return [h * .42, h * 1.5]; };
  const r0 = helio(A, t0), leg = (p, ta, q, tb) => { const w = lambert(helio(p, ta), helio(q, tb), tb - ta); return w && { r: helio(p, ta), v: w[0], ta, tb, end: w[1] }; }, N = C ? 16 : 34; let best = null;
  const [a0, a1] = span(A, B);
  for (let i = 0; i <= N; i++) {
    const t1 = t0 + mix(a0, a1, i / N), l1 = leg(A, t0, B, t1); if (!l1) continue; const go = dv(l1.v, A, t0);
    if (!C) { const cost = go + .4 * dv(l1.end, B, t1); if (go < limit && (!best || cost < best.cost)) best = { cost, legs: [l1] }; continue; }
    if (go > limit) continue; const vb = helioV(B, t1), vin = V.sub(l1.end, vb), si = V.len(vin) * KMS, [b0, b1] = span(B, C);
    const test = t2 => { const l2 = leg(B, t1, C, t2); if (!l2) return null; const vout = V.sub(l2.v, vb), so = V.len(vout) * KMS, turn = Math.acos(clamp(V.dot(vin, vout) / (V.len(vin) * V.len(vout)), -1, 1)), [mu, rp] = FLYBY[B.name], most = 2 * Math.asin(1 / (1 + rp * si * si / mu)); return { gap: so - si, turn, most, l2 }; };
    let last = null; for (let j = 0; j <= N; j++) { // find where the speeds in and out match, then close in on it
      const t2 = t1 + mix(b0, b1, j / N), k = test(t2); if (k && last && k.gap * last.gap < 0) {
        let lo = last.t2, hi = t2, m = null; for (let n = 0; n < 14; n++) { const mid = (lo + hi) / 2; m = test(mid); if (!m) break; if (m.gap * last.gap > 0) lo = mid; else hi = mid; }
        if (m && Math.abs(m.gap) < .1 && m.turn < m.most && m.turn > .12) { const cost = go + .1 * dv(m.l2.end, C, m.l2.tb); if (!best || cost < best.cost) best = { cost, legs: [l1, m.l2] }; } }
      last = k && { ...k, t2 }; }
  }
  return best;
}
class Rockets {
  constructor(S) {
    this.S = S; this.list = []; this.wait = 1.2; this.news = ''; this.newsT = 0; this.max = 16; this.clock = 0; this.counts = { Earth: 0, Moon: 0, Mars: 0 };
    this.P = Object.fromEntries(S.planets.map(p => [p.name, p])); this.P.Moon = S.moons[0];
    this.L = new Lines(this.max * 1450); this.H = new Lines(this.max * 8); this.cloud = S.r.cloud(this.max * 2, new Float32Array(this.max * 10));
    // some slingshots already on their way when the scene opens
    const jd = S.jd; let n = 0; for (const names of [['Earth', 'Jupiter', 'Saturn'], ['Earth', 'Venus', 'Mars'], ['Earth', 'Jupiter', 'Uranus'], ['Earth', 'Jupiter', 'Neptune']]) for (let back = 60; back < 900 && n < 3; back += 45) { const m = planMission(names.map(k => this.P[k]), jd - back, 10.5); if (m && m.legs[1].tb > jd + 200) { this.fly(names, m, jd - back, true); n++; break; } }
  }
  fly(names, m, t0, old) {
    const legs = m.legs, P = this.P, k = { names, legs, t0, t1: legs[legs.length - 1].tb, age: old ? 99 : 0, land: 0, path: [], from: P[names[0]], to: P[names[names.length - 1]] };
    if (legs[1]) { // the ship passes on the outside of the bend, so the planet pulls its path round
      const w = V.unit(V.sub(legs[1].v, legs[0].end)); k.by = P[names[1]]; k.side = V.unit([-w[0], -w[2], w[1]]); }
    this.dress(k); for (const [i, l] of legs.entries()) { const n = clamp(Math.round((l.tb - l.ta) / 4), 110, 480); for (let j = i ? 1 : 0; j <= n; j++) { const t = mix(l.ta, l.tb, .5 - .5 * Math.cos(Math.PI * j / n)); k.path.push([t, ...this.arc(k, t)]); } }
    this.list.push(k); return k;
  }
  dress(k) { // launch direction and orbit plane, starting from a real launch site when leaving Earth
    const b = k.from, [la, lo] = b === this.P.Earth ? SITES[Math.floor(rnd(SITES.length))] : [rnd(-35, 35), rnd(-180, 180)], a = la * RAD, o = lo * RAD, l = [Math.cos(a) * Math.cos(o), Math.sin(a), -Math.cos(a) * Math.sin(o)], m = frame(b.tilt || 0, b.spin || 0), T = (x, y, z) => [m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z];
    k.u = T(...l); k.e = V.unit(V.cross(T(0, 1, 0), k.u)); const x = rnd(TAU), t = k.to.tilt || 0; k.lu = [Math.cos(x), 0, -Math.sin(x)]; k.lu = V.unit([k.lu[0] * Math.cos(t), k.lu[0] * Math.sin(t), k.lu[2]]); k.le = V.unit(V.cross([-Math.sin(t), Math.cos(t), 0], k.lu)); k.hist = [];
  }
  arc(k, t) { // interplanetary position at day t, bent round the flyby planet
    const l = k.legs[1] && t > k.legs[1].ta ? k.legs[1] : k.legs[0], p = toDraw(propagate(l.r, l.v, t - l.ta)); if (!k.by) return p;
    const c = toDraw(helio(k.by, t)), d = V.len(V.sub(p, c)), R = k.by.R; return V.add(p, k.side, 1.75 * R * Math.exp(-((d / (3.2 * R)) ** 2)));
  }
  lift(k, a) { const h = 1 + .42 * ease(clamp(a / 4.5, 0, 1)), w = .75 * Math.max(0, a - .7 + .7 * Math.exp(-a / .7)), c = Math.cos(w) * h * k.from.R, s = Math.sin(w) * h * k.from.R; return [0, 1, 2].map(i => k.u[i] * c + k.e[i] * s); }
  drop(k, left) { const h = 1 + .42 * ease(clamp(left / 4.5, 0, 1)), w = -.75 * Math.max(0, left - .7 + .7 * Math.exp(-left / .7)), c = Math.cos(w) * h * k.to.R, s = Math.sin(w) * h * k.to.R; return [0, 1, 2].map(i => k.lu[i] * c + k.le[i] * s); }
  launch(near) {
    const P = this.P, jd = this.S.jd, x = Math.random(), from = x < .9 ? 'Earth' : x < .98 ? 'Moon' : 'Mars'; let done = null;
    const go = (names, lim) => { const at = names[0] === 'Moon' ? ['Earth', ...names.slice(1)] : names, m = planMission(at.map(n => P[n]), jd, lim); if (m) { const k = this.fly(at, m, jd); if (names[0] === 'Moon') { k.from = P.Moon; k.names = names; this.dress(k); } done = k; } return m; };
    const busy = names => names.length > 2 && (this.list.filter(k => k.by).length > 4 || this.list.some(k => k.by && k.names.join() === names.join() && jd - k.t0 < 250));
    if (from === 'Mars') { if (!go(['Mars', 'Earth'], 9)) go(['Mars', 'Earth'], 60); }
    else if (from === 'Moon') { if (Math.random() < .5) go(['Moon', 'Mars'], 8); }
    else if (Math.random() < (near ? .3 : .8)) for (const r of [['Venus', 'Mars'], ['Jupiter', 'Saturn'], ['Mars'], ['Jupiter', 'Uranus'], ['Jupiter', 'Neptune'], ['Mars']].sort(() => Math.random() - .5)) if (!busy(['Earth', ...r]) && go(['Earth', ...r], r.length > 1 ? 10.5 : 7)) break;
    if (!done && from !== 'Mars') { const a = P[from], b = from === 'Moon' ? P.Earth : P.Moon, loop = from === 'Earth' && Math.random() < .3; done = { names: loop ? ['Earth', 'Moon', 'Earth'] : [from, from === 'Moon' ? 'Earth' : 'Moon'], hop: true, loop, from: a, to: loop ? a : b, mid: b, age: 0, land: 0, T: loop ? 21 : 15, bend: rnd(.12, .3) * (Math.random() < .5 ? -1 : 1) }; this.dress(done); this.list.push(done); }
    if (done) { this.counts[from]++; const n = done.names, mid = n.length > 2; this.news = 'rocket from ' + (n[0] === 'Moon' ? 'the Moon' : n[0]) + (done.loop ? ' looping round the Moon' : ' to ' + (n[n.length - 1] === 'Moon' ? 'the Moon' : n[n.length - 1]) + (mid ? ', slingshot past ' + n[1] : '')); this.newsT = 6; }
  }
  clear(p, b, k) { const d = V.sub(p, b.pos), l = V.len(d), m = b.R * k; return l < m ? V.add(b.pos, d, m / (l || 1)) : p; }
  hop(k) { // Earth-Moon flights, in seconds of screen time
    const a = k.age, A = k.from.pos, B = k.to.pos, up = V.add(A, this.lift(k, Math.min(a, 5) + 1.2 * (1 - Math.exp(-Math.max(0, a - 5) / 1.2)))), left = k.T - a, dn = V.add(B, this.drop(k, Math.min(left, 5) + 1.2 * (1 - Math.exp(-Math.max(0, left - 5) / 1.2)))); let p;
    if (k.loop) { // free-return figure eight: swing behind the Moon and fall home
      const M = k.mid.pos, d = V.sub(M, A), l = V.len(d), f = V.unit(d), g = V.unit(V.cross([0, 1, 0], f)), s = ease(clamp((a - 4) / (k.T - 8), 0, 1)), q = s * TAU, far = l + k.mid.R * 2, x = far * (1 - Math.cos(q)) / 2, y = -Math.sin(2 * q) * .3 * l * .55 * Math.sign(k.bend) * Math.sqrt(Math.sin(q / 2) ** 2 + .02), w = 1 - ease(clamp((a - 4) / 5, 0, 1)), z = 1 - ease(clamp((left - 4) / 5, 0, 1));
      p = [0, 1, 2].map(i => A[i] + (f[i] * x + g[i] * y) * (1 - Math.max(w, z)) + (up[i] - A[i]) * w + (dn[i] - A[i]) * z); if (a > 4) p = this.clear(p, k.mid, 1.45);
    } else { const s = ease(clamp((a - 3.5) / (k.T - 7), 0, 1)), d = V.sub(B, A), g = V.unit(V.cross([0, 1, 0], d)), y = Math.sin(s * Math.PI) ** 2 * k.bend * V.len(d); p = [0, 1, 2].map(i => mix(up[i], dn[i], s) + g[i] * y); }
    if (a > 4) p = this.clear(p, k.from, 1.25); if (left > 4) p = this.clear(p, k.to, 1.25); return p;
  }
  step(dt, shot) {
    const jd = this.S.jd, near = shot.on === 'Earth'; this.clock += dt; this.newsT -= dt; if (this.newsT < 0) this.news = '';
    this.wait -= dt; if (this.wait < 0) { this.wait = near ? rnd(2.2, 4) : rnd(3.5, 7); if (this.list.length < this.max) this.launch(near); }
    for (const k of this.list) {
      k.age += dt; let p; const ref = k.hop ? this.P.Earth.pos : [0, 0, 0];
      if (k.hop) { const w = V.sub(this.hop(k), ref); k.ease = k.ease && k.age > .6 ? V.add(k.ease, V.sub(w, k.ease), 1 - Math.exp(-dt * 5)) : w; p = V.add(ref, k.ease); if (k.age > k.T) k.land += dt; }
      else {
        const t = Math.min(jd, k.t1), c = this.arc(k, t); if (jd >= k.t1) k.land += dt;
        const A = k.from, B = k.to, base = k.from === this.P.Moon ? this.P.Earth.pos : A.pos, wa = 1 - ease(clamp((V.len(V.sub(c, base)) - .1 * A.R) / (4.5 * A.R + 1), 0, 1)), wb = jd >= k.t1 ? 1 : 1 - ease(clamp(V.len(V.sub(c, B.pos)) / (4.5 * B.R + .5), 0, 1)), la = this.lift(k, k.age), lb = this.drop(k, Math.max(0, 5 - k.land));
        p = c.map((x, i) => jd >= k.t1 ? B.pos[i] + lb[i] : x + wa * (la[i] + A.pos[i] - base[i]) + wb * lb[i]); if (k.age > 4.5) p = this.clear(p, A, 1.25); if (!k.land) p = this.clear(p, B, 1.25); if (k.by) p = this.clear(p, k.by, 1.25);
      }
      const h = k.hist, q = V.sub(p, ref), e = h[h.length - 1]; if (!e || V.len(V.sub(q, e)) > .012) { if (e) k.dir = V.unit(V.sub(q, e)); h.push(q); if (h.length > (k.hop ? 420 : 160)) h.shift(); } k.pos = p;
    }
    this.list = this.list.filter(k => k.land < (k.hop ? 4 : 9));
  }
  draw(cam) {
    const L = this.L, H = this.H, C = this.cloud, jd = this.S.jd; L.clear(); H.clear(); C.look.fill(0); C.pos.fill(0);
    this.list.forEach((k, n) => {
      const fade = 1 - clamp((k.land - (k.hop ? 1.5 : 5)) / (k.hop ? 2.5 : 4), 0, 1), ref = k.hop ? this.P.Earth.pos : [0, 0, 0], c = k.by ? [1, .5, .95] : k.names[0] === 'Mars' ? [1, .5, .3] : k.names[0] === 'Moon' ? [.8, .85, 1] : [1, .78, .4];
      if (k.path) { const F = k.from.R * 2.5; // flown part bright, planned part faint and dashed
        const st = k.path[0]; let run = 0, was = st; for (const q of k.path) { const [t, x, y, z] = q; run += Math.hypot(x - was[1], y - was[2], z - was[3]); was = q; const gap = run % 1.2 > .6; const near = clamp(Math.hypot(x - st[1], y - st[2], z - st[3]) / F - .4, 0, 1), done = t <= jd; if (!done && gap) L.cut(); else L.add(x, y, z, c[0], c[1], c[2], near * fade * (done ? .5 : .2)); } L.cut(); }
      const h = k.hist; h.forEach((q, i) => { const u = (i + 1) / h.length; L.add(q[0] + ref[0], q[1] + ref[1], q[2] + ref[2], c[0], c[1], c[2], .85 * u * u * fade); }); L.cut();
      if (k.land > 0 && k.hop || k.land > 5) return; const p = k.pos, d = k.dir || k.u, far = V.len(V.sub(cam.eye, p)), z = Math.max(.03, far * .0045), burn = k.age < 5 ? 1 : (k.hop ? k.T - k.age < 3.5 : k.land > 0) ? .8 : .22, fl = burn * (.8 + .2 * Math.sin(this.clock * 40 + n));
      H.add(p[0] - d[0] * z, p[1] - d[1] * z, p[2] - d[2] * z, .75, .8, .9, 1.1); H.add(p[0] + d[0] * z, p[1] + d[1] * z, p[2] + d[2] * z, 1, 1, 1, 1.6); H.cut();
      const f = V.add(p, d, -z * 1.6); C.pos.set(f, n * 6); C.look.set([z * (2.2 + 3.2 * fl), 1, .55, .18, 2.2 * fl], n * 10); C.pos.set(p, n * 6 + 3); C.look.set([z * 2.4, .85, .92, 1, .8], n * 10 + 5);
    });
    const r = this.S.r; r.drawLines(cam, L, 1.7); r.drawCloud(cam, C, true); r.drawLines(cam, H, 3.4);
  }
  dispose() { this.S.r.freeCloud(this.cloud); }
}
class Solar {
  constructor(r) {
    this.r = r; this.title = 'Solar system'; this.bloom = .16;
    this.jd = Date.now() / 864e5 + 2440587.5; this.moonT = 0; this.L = new Lines(9 * 420 + 60);
    this.sun = { pos: [0, 0, 0], R: 2.3, kind: 0, c1: [3.6, 2.5, 1.2], c2: [2.6, 1.15, .28] };
    this.planets = PLANETS.map(p => ({ ...p, pos: [0, 0, 0], spin: rnd(TAU), o: orbit(p.el) }));
    this.moons = MOONS.map(m => ({ host: this.planets.find(p => p.name === m[0]), d: m[1], R: m[2], n: TAU / m[3], ph: rnd(TAU), map: m[0] === 'Earth' && 'moon', pos: [0, 0, 0], kind: 1, c1: m[4], c2: m[4].map(x => x * .7), seed: m[1] * 9 }));
    // asteroid belt and Kuiper belt, each particle on its own Kepler-speed circle
    const n = this.nb = 5200, look = new Float32Array(n * 5); this.belt = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      const k = i > 3000, a = k ? 39.5 + Math.abs(gauss()) * 4 : clamp(2.68 + gauss() * .27, 2.1, 3.4), s = rnd(.55, 1.1);
      this.belt.set([SCALE * Math.sqrt(a), rnd(TAU), TAU / (365.25 * Math.pow(a, 1.5)), gauss() * (k ? 1.6 : .5)], i * 4);
      look.set(k ? [.2 * s, .5, .66, .95, .42] : [.105 * s, .95, .77, .55, .5], i * 5);
    }
    this.cloud = r.cloud(n, look);
    // comet 2P/Encke: real orbit shape, perihelion 22 Oct 2023, period 3.30 years
    this.comet = orbit([2.215, .848, 11.8, 0, 161.1, 334.6]); this.cpos = [0, 0, 0]; this.cprev = [0, 0, 0];
    const q = this.nt = 900, tl = new Float32Array(q * 5); this.seedT = Float32Array.from({ length: q * 4 }, (_, i) => i % 4 ? gauss() : Math.random());
    this.tail = r.cloud(q, tl);
    this.shots = [
      { dist: 62, pitch: .5, yaw: .4, rate: .02, days: 9, secs: 24 },
      { on: 'Earth', dist: 5.2, pitch: .3, off: .6, rate: .03, days: .15, secs: 28 },
      { on: 'Saturn', dist: 9.5, pitch: .3, off: .75, rate: .02, days: .5, secs: 20 },
      { dist: 30, pitch: .24, yaw: 2.4, rate: .03, days: 4, secs: 20 },
      { on: 'Jupiter', dist: 9, pitch: .1, off: -.8, rate: .022, days: .4, secs: 20 },
      { dist: 118, pitch: .85, yaw: 4, rate: .02, days: 50, secs: 26 },
      { on: 'Earth', dist: 3.4, pitch: .16, off: .75, rate: .02, days: .15, secs: 20 },
      { on: 'Mars', dist: 3, pitch: .12, off: -.8, rate: .025, days: .2, secs: 16 },
      { on: 'Neptune', dist: 5.5, pitch: .1, off: .9, rate: .02, days: 2, secs: 16 }
    ];
    this.duration = this.shots.reduce((a, s) => a + s.secs, 0); this.i = 0; this.st = 0; this.place(); this.rockets = new Rockets(this);
  }
  place() {
    const T = (this.jd - 2451545) / 36525, L = this.L; L.clear(); const v = [0, 0, 0];
    for (const p of this.planets) {
      const el = p.el; p.E = solveKepler((el[3] + el[6] * T - el[4]) * RAD, el[1]); onOrbit(p.o, p.E, p.pos);
      for (let k = 0; k < 400; k++) { const u = Math.pow(k / 399, 1.5); onOrbit(p.o, p.E - u * TAU, v); const a = .055 + .62 * Math.pow(1 - u, 4); L.add(v[0], v[1], v[2], p.line[0], p.line[1], p.line[2], a); } L.cut();
    }
    for (const m of this.moons) { const a = m.ph + m.n * this.moonT, c = Math.cos(a) * m.d, s = Math.sin(a) * m.d, h = m.host, t = h.name === 'Earth' ? .09 : h.tilt; m.spin = a + Math.PI; m.pos[0] = h.pos[0] + c * Math.cos(t); m.pos[1] = h.pos[1] + c * Math.sin(t); m.pos[2] = h.pos[2] - s; }
    const E = solveKepler(TAU * (this.jd - 2460239.5) / 1204, this.comet.e); onOrbit(this.comet, E, this.cpos); onOrbit(this.comet, E - .02, this.cprev);
    for (let k = 0; k < 400; k++) { onOrbit(this.comet, E - k / 399 * TAU, v); L.add(v[0], v[1], v[2], .5, .9, .85, .03 + .12 * Math.pow(1 - k / 399, 3)); } L.cut();
  }
  shot(s, t, out) {
    const p = s.on && this.planets.find(q => q.name === s.on); let yaw = s.yaw;
    if (p) yaw = Math.atan2(-p.pos[0], -p.pos[2]) + s.off;
    out.t = p ? p.pos : [0, 0, 0]; out.y = yaw + s.rate * t; out.p = s.pitch + .04 * Math.sin(t * .13); out.d = s.dist * (1 - .1 * t / s.secs); return out;
  }
  step(dt, time) {
    this.st += dt; const S = this.shots; let s = S[this.i];
    if (this.st > s.secs) { this.st = 0; this.i = (this.i + 1) % S.length; s = S[this.i]; }
    const prev = S[(this.i + S.length - 1) % S.length], first = time < S[0].secs && this.i === 0, k = first ? 1 : ease(clamp(this.st / 7, 0, 1));
    this.jd += dt * mix(prev.days, s.days, k); this.moonT += dt * .35;
    for (const p of this.planets) p.spin += dt * (p.name === 'Venus' ? -.02 : p.kind === 2 ? .12 : .07);
    this.place(); this.rockets.step(dt, s, mix(prev.days, s.days, k));
    const a = this.shot(prev, prev.secs + this.st, {}), b = this.shot(s, this.st, {});
    this.cam = { t: a.t.map((x, i) => mix(x, b.t[i], k)), y: a.y + wrap(b.y - a.y) * k, p: mix(a.p, b.p, k), d: Math.exp(mix(Math.log(a.d), Math.log(b.d), k)) };
    const day = this.jd - 2451545, c = this.cloud.pos, B = this.belt;
    for (let i = 0, j = 0, q = 0; i < this.nb; i++, j += 4) { const w = B[j + 1] + B[j + 2] * day, r = B[j]; c[q++] = Math.cos(w) * r; c[q++] = B[j + 3]; c[q++] = -Math.sin(w) * r; }
    // comet tail: gas streams straight away from the Sun, dust lags behind along the orbit
    const h = this.cpos, l = Math.hypot(...h), g = clamp(130 / (l * l), .03, 1.5), P = this.tail.pos, K = this.tail.look, sd = this.seedT, bx = this.cprev[0] - h[0], by = this.cprev[1] - h[1], bz = this.cprev[2] - h[2], bl = Math.hypot(bx, by, bz) || 1;
    for (let i = 0; i < this.nt; i++) {
      const s0 = (sd[i * 4] + time * .11) % 1, dust = i % 2, w = s0 * (dust ? .5 : .16) + .04, len = (dust ? 3.6 : 6) * Math.min(g, 1) * s0, lag = dust ? 2.4 * s0 * s0 * Math.min(g, 1) / bl : 0;
      P[i * 3] = h[0] * (1 + len / l) + bx * lag + sd[i * 4 + 1] * w; P[i * 3 + 1] = h[1] * (1 + len / l) + by * lag + sd[i * 4 + 2] * w; P[i * 3 + 2] = h[2] * (1 + len / l) + bz * lag + sd[i * 4 + 3] * w;
      const f = Math.pow(1 - s0, 1.6) * g * .34; K.set(i ? [.3, dust ? 1 : .4, dust ? .85 : .8, dust ? .62 : 1, f] : [1.1, .7, 1, .9, 1.3 * Math.min(g + .2, 1)], i * 5);
    }
    P[0] = h[0]; P[1] = h[1]; P[2] = h[2];
  }
  detail() { const s = this.shots[this.i], d = new Date((this.jd - 2440587.5) * 864e5).toISOString().slice(0, 10); return (s.on ? s.on + ', ' : '') + d + (this.rockets.news ? ' · ' + this.rockets.news : ''); }
  draw(cam, time) {
    const r = this.r, l = [0, 0, 0]; r.drawCloud(cam, r.stars, false, true); r.drawBody(cam, this.sun, l, time);
    for (const p of this.planets) r.drawBody(cam, p, l, time); for (const m of this.moons) r.drawBody(cam, m, l, time);
    r.drawLines(cam, this.L, 1.5); r.drawCloud(cam, this.cloud); r.drawCloud(cam, this.tail, true);
    r.drawRing(cam, this.planets[5], l); this.rockets.draw(cam);
  }
  dispose() { this.r.freeCloud(this.cloud); this.r.freeCloud(this.tail); this.rockets.dispose(); }
}

/* ---------- scene: three-body problem ---------- */
// Periodic solutions: Moore / Chenciner-Montgomery figure eight, then Suvakov & Dmitrasinovic (2013).
// Bodies start at (-1,0) (1,0) (0,0) with velocities v, v, -2v.
const ORBITS = [
  { name: 'Figure eight', T: 6.3259, eight: true }, { name: 'Butterfly', T: 6.2356, v: [.30689, .12551] }, { name: 'Moth', T: 14.8939, v: [.46444, .39606] },
  { name: 'Dragonfly', T: 21.271, v: [.08058, .58884] }, { name: 'Yin-yang', T: 17.3284, v: [.51394, .30474] }
];
const HUES = [[1, .42, .16], [.22, .62, 1], [.95, .85, .5]];
function accel(s, m, a) {
  a.fill(0);
  for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) { const x = s[j * 3] - s[i * 3], y = s[j * 3 + 1] - s[i * 3 + 1], z = s[j * 3 + 2] - s[i * 3 + 2], q = x * x + y * y + z * z + 1e-7, k = 1 / (q * Math.sqrt(q)); a[i * 3] += m[j] * x * k; a[i * 3 + 1] += m[j] * y * k; a[i * 3 + 2] += m[j] * z * k; a[j * 3] -= m[i] * x * k; a[j * 3 + 1] -= m[i] * y * k; a[j * 3 + 2] -= m[i] * z * k; }
}
const A = new Float64Array(9), CB = 2 ** (1 / 3), W1 = 1 / (2 - CB), W0 = -CB * W1, CC = [W1 / 2, (W0 + W1) / 2, (W0 + W1) / 2, W1 / 2], DD = [W1, W0, W1];
function advance(sys, dt) { // 4th-order symplectic steps that shrink when two bodies come close
  const { x, v, m } = sys;
  for (let left = dt, g = 0; left > 1e-12 && g < 4000; g++) {
    let q = 1e9; for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) q = Math.min(q, (x[i * 3] - x[j * 3]) ** 2 + (x[i * 3 + 1] - x[j * 3 + 1]) ** 2 + (x[i * 3 + 2] - x[j * 3 + 2]) ** 2);
    const h = Math.min(left, Math.max(.012 * Math.pow(q, .75), 1e-6)); left -= h;
    for (let k = 0; k < 4; k++) { for (let i = 0; i < 9; i++) x[i] += CC[k] * h * v[i]; if (k < 3) { accel(x, m, A); for (let i = 0; i < 9; i++) v[i] += DD[k] * h * A[i]; } }
  }
}
function startOrbit(o) {
  if (o.eight) { const a = .97000436, b = -.24308753, c = -.93240737, d = -.86473146; return { m: [1, 1, 1], x: new Float64Array([a, b, 0, -a, -b, 0, 0, 0, 0]), v: new Float64Array([-c / 2, -d / 2, 0, -c / 2, -d / 2, 0, c, d, 0]) }; }
  const [p, q] = o.v; return { m: [1, 1, 1], x: new Float64Array([-1, 0, 0, 1, 0, 0, 0, 0, 0]), v: new Float64Array([p, q, 0, p, q, 0, -2 * p, -2 * q, 0]) };
}
class ThreeBody {
  constructor(r) {
    this.r = r; this.title = 'Three-body problem'; this.bloom = .2; this.duration = 110; this.N = 1500; this.L = new Lines(6 * 1510 + 60 * 90); this.G = new Lines(2 * 45 * 64);
    this.order = ORBITS.slice(1).sort(() => Math.random() - .5); this.order.unshift(ORBITS[0]); this.k = -1; this.dist = 5; this.yaw = rnd(TAU); this.mid = [0, 0, 0]; this.nextAct();
  }
  nextAct() {
    this.k++; this.t = 0; this.fade = 0; this.acc = 0;
    if (this.k % 3 === 2) { // chaos: two copies of one system, started a hair apart
      const m = [rnd(.7, 1.4), rnd(.7, 1.4), rnd(.7, 1.4)], x = new Float64Array(9), v = new Float64Array(9), M = m[0] + m[1] + m[2], ph = rnd(TAU);
      for (let i = 0; i < 3; i++) { const a = ph + i * TAU / 3 + rnd(-.35, .35), q = rnd(.9, 1.35), s = rnd(.3, .6); x.set([Math.cos(a) * q, Math.sin(a) * q, rnd(-.3, .3)], i * 3); v.set([-Math.sin(a) * s, Math.cos(a) * s, rnd(-.12, .12)], i * 3); }
      for (let c = 0; c < 3; c++) { let p = 0, q = 0; for (let i = 0; i < 3; i++) { p += m[i] * v[i * 3 + c]; q += m[i] * x[i * 3 + c]; } for (let i = 0; i < 3; i++) { v[i * 3 + c] -= p / M; x[i * 3 + c] -= q / M; } }
      const y = x.slice(); y[0] += .002; this.sys = [{ m, x, v }, { m, x: y, v: v.slice() }]; this.orbit = null; this.end = 34;
    } else { const o = this.order[(this.k - Math.floor(this.k / 3)) % this.order.length]; this.orbit = o; this.sys = [startOrbit(o)]; this.end = Math.max(16, Math.min(34, o.T * 2.6 / .75)); }
    for (const s of this.sys) { s.h = new Float32Array(this.N * 9); s.c = 0; }
  }
  step(dt) {
    this.t += dt; this.acc += dt * .75; const H = .0065;
    while (this.acc >= H) { this.acc -= H; for (const s of this.sys) { advance(s, H); s.h.set(s.x, (s.c++ % this.N) * 9); } }
    const s = this.sys[0], x = s.x; let far = 1.1; for (let i = 0; i < 3; i++) far = Math.max(far, Math.hypot(x[i * 3], x[i * 3 + 1], x[i * 3 + 2]));
    if (!this.orbit && far > 5.5) this.end = Math.min(this.end, this.t + 2.5);
    this.fade = clamp(this.t / 1.5, 0, 1) * clamp((this.end - this.t) / 1.5, 0, 1); if (this.t >= this.end) return this.nextAct();
    const want = 1.9 + Math.min(far, 5.5) * 2.3; this.dist += (want - this.dist) * (1 - Math.exp(-dt * .7)); this.yaw += dt * .06;
    this.cam = { t: [0, -.12, 0], y: this.yaw, p: .62 + .22 * Math.sin(this.t * .11), d: this.dist };
  }
  detail() { return this.orbit ? this.orbit.name + ', a repeating orbit' : 'Chaos: the white ghosts started 0.2% apart'; }
  draw(cam, time) {
    const r = this.r, L = this.L, G = this.G, N = this.N, f = this.fade; r.drawCloud(cam, r.stars, false, true); L.clear(); G.clear();
    this.sys.forEach((s, g) => { const n = Math.min(s.c, N), h = s.h; if (!n) return;
      for (let b = 0; b < 3; b++) { const c = g ? [.75, .85, 1] : HUES[b];
        for (let k = n; k > 0; k--) { const o = ((s.c - k) % N) * 9 + b * 3, u = 1 - k / N, a = (g ? .16 : .95) * u * u * f + (g ? 0 : .03 * f); L.add(h[o], h[o + 2], -h[o + 1], c[0], c[1], c[2], a); } L.cut(); } });
    // rubber-sheet grid showing the combined potential
    const s = this.sys[0], x = s.x, E = 4.2, n = 44, q = 60, dip = (X, Z) => { let y = -.75; for (let i = 0; i < 3; i++) y -= .15 * s.m[i] / Math.sqrt((X - x[i * 3]) ** 2 + (Z + x[i * 3 + 1]) ** 2 + .035); return y; };
    for (let d = 0; d < 2; d++) for (let i = 0; i <= n; i++) { const a = (i / n * 2 - 1) * E; for (let k = 0; k <= q; k++) { const b = (k / q * 2 - 1) * E, X = d ? a : b, Z = d ? b : a, w = Math.max(0, 1 - Math.hypot(X, Z) / E); G.add(X, dip(X, Z), Z, .24, .4, .75, .3 * w * f); } G.cut(); }
    if (f > .02) for (let g = this.sys.length - 1; g >= 0; g--) for (let i = 0; i < 3; i++) { const w = this.sys[g], c = g ? [.6, .7, .9] : HUES[i], R = (g ? .022 : .062) * Math.cbrt(w.m[i]) * f; r.drawBody(cam, { pos: [w.x[i * 3], w.x[i * 3 + 2], -w.x[i * 3 + 1]], R, kind: 0, c1: c.map(v => v * 3 * f + .8 * f), c2: c.map(v => v * 2.6 * f), seed: i }, [0, 9, 0], time); }
    r.drawLines(cam, G, 1); r.drawLines(cam, L, 2.6);
  }
  dispose() { }
}

/* ---------- scene: galaxy collision ---------- */
class Galaxies {
  constructor(r) {
    this.r = r; this.title = 'Galaxy collision'; this.bloom = .22; this.duration = 85; this.t = 0; this.acc = 0; this.yaw = rnd(TAU); this.dist = 27;
    const n = this.n = 26000, look = new Float32Array(n * 5); this.cloud = r.cloud(n, look); this.v = new Float32Array(n * 3); const P = this.cloud.pos, V = this.v;
    const m = [30, 19], d = 15, M = m[0] + m[1], peri = 4.2, sp = Math.sqrt(2 * M / d) * .93, vt = Math.sqrt(2 * M * peri) / d * .93, vr = -Math.sqrt(Math.max(sp * sp - vt * vt, 0));
    const f = [m[1] / M, -m[0] / M]; this.core = f.map((k, i) => ({ m: m[i], s: i ? .9 : 1.15, x: [k * d, k * 1.2, 0], v: [k * vr, 0, k * vt] }));
    const pose = [[rnd(-.5, .5), rnd(TAU)], [rnd(.7, 1.3), rnd(TAU)]], split = Math.floor(n * .6);
    for (let i = 0; i < n; i++) {
      const g = i < split ? 0 : 1, c = this.core[g], big = g ? 4 : 5.6, bulge = Math.random() < .2, arm = Math.random() < .62; let q = bulge ? Math.abs(gauss()) * .55 + .03 : clamp(-Math.log(1 - Math.random() * .96) * big * .36, .3, big);
      const a = arm && !bulge ? Math.floor(rnd(2)) * Math.PI + Math.log(q + .3) * 2.3 + gauss() * .27 : rnd(TAU), z = gauss() * (bulge ? .3 * Math.exp(-q) : .07), vc = Math.sqrt(c.m * q * q / Math.pow(q * q + c.s * c.s, 1.5));
      let x = Math.cos(a) * q, y = z, w = Math.sin(a) * q, vx = Math.sin(a) * vc, vy = 0, vz = -Math.cos(a) * vc;
      const [ti, tw] = pose[g], ct = Math.cos(ti), st = Math.sin(ti), cw = Math.cos(tw), sw = Math.sin(tw), rot = (X, Y, Z) => { const y1 = Y * ct - Z * st, z1 = Y * st + Z * ct; return [X * cw + z1 * sw, y1, -X * sw + z1 * cw]; };
      const p = rot(x, y, w), u = rot(vx, vy, vz); for (let k = 0; k < 3; k++) { P[i * 3 + k] = p[k] + c.x[k]; V[i * 3 + k] = u[k] + c.v[k]; }
      const e = q / big, hii = arm && !bulge && Math.random() < .03, t = clamp(e * 1.5, 0, 1), y0 = [1, .74, .42], ou = g ? [1, .5, .34] : [.36, .58, 1], col = hii ? [1, .22, .45] : y0.map((v, k) => mix(v, ou[k], bulge ? 0 : t));
      look.set([hii ? .26 : rnd(.07, .14), ...col, hii ? .5 : (bulge ? .2 : .30) * rnd(.5, 1.3)], i * 5);
    }
    const g = this.r.gl; g.bindBuffer(g.ARRAY_BUFFER, this.cloud.b); g.bufferSubData(g.ARRAY_BUFFER, 0, look);
    this.glow = r.cloud(2, new Float32Array([2.6, 1, .72, .42, .5, 2, 1, .62, .4, .42]));
  }
  kick(h) {
    const P = this.cloud.pos, V = this.v, [a, b] = this.core, sa = a.s * a.s, sb = b.s * b.s, [ax, ay, az] = a.x, [bx, by, bz] = b.x;
    for (let i = 0, e = this.n * 3; i < e; i += 3) {
      const x = P[i], y = P[i + 1], z = P[i + 2], x1 = ax - x, y1 = ay - y, z1 = az - z, x2 = bx - x, y2 = by - y, z2 = bz - z, q1 = x1 * x1 + y1 * y1 + z1 * z1 + sa, q2 = x2 * x2 + y2 * y2 + z2 * z2 + sb, k1 = h * a.m / (q1 * Math.sqrt(q1)), k2 = h * b.m / (q2 * Math.sqrt(q2));
      P[i] = x + (V[i] += x1 * k1 + x2 * k2) * h; P[i + 1] = y + (V[i + 1] += y1 * k1 + y2 * k2) * h; P[i + 2] = z + (V[i + 2] += z1 * k1 + z2 * k2) * h;
    }
    const d = [0, 1, 2].map(k => b.x[k] - a.x[k]), q = d[0] ** 2 + d[1] ** 2 + d[2] ** 2, k = 1 / Math.pow(q + 1.5, 1.5), fr = .16 * Math.exp(-q / 30); // fr stands in for dynamical friction, which makes the cores merge
    for (let c = 0; c < 3; c++) { const rel = b.v[c] - a.v[c], M = a.m + b.m; a.v[c] += h * (b.m * d[c] * k + fr * rel * b.m / M); b.v[c] -= h * (a.m * d[c] * k + fr * rel * a.m / M); a.x[c] += a.v[c] * h; b.x[c] += b.v[c] * h; }
  }
  step(dt) {
    this.t += dt; this.acc = Math.min(this.acc + dt * .55, .06); while (this.acc >= .012) { this.acc -= .012; this.kick(.012); }
    this.yaw += dt * .045; const u = clamp(this.t / 85, 0, 1); this.cam = { t: [0, 0, 0], y: this.yaw, p: .55 + .4 * Math.sin(this.t * .06), d: 25 - 5 * Math.sin(u * Math.PI) + 5 * u };
    this.core.forEach((c, i) => this.glow.pos.set(c.x, i * 3));
  }
  detail() { return this.n.toLocaleString('en-US') + ' stars pulled by two moving cores'; }
  draw(cam) { const r = this.r; r.drawCloud(cam, r.stars, false, true); r.drawCloud(cam, this.cloud); r.drawCloud(cam, this.glow); }
  dispose() { this.r.freeCloud(this.cloud); this.r.freeCloud(this.glow); }
}

/* ---------- scene: black hole ---------- */
class BlackHole {
  constructor(r) { this.r = r; this.title = 'Black hole'; this.bloom = .09; this.duration = 70; this.t = 0; this.yaw = rnd(TAU); this.scale = .62; }
  step(dt) { this.t += dt; this.yaw += dt * .03; this.cam = { t: [0, 0, 0], y: this.yaw, p: .17 + .13 * Math.sin(this.t * .075), d: 20 - 5 * Math.sin(this.t * .045) }; }
  detail() { return 'Light paths bent by gravity, traced per pixel'; }
  draw(cam) { const gl = this.r.gl, u = this.r.use('hole'); gl.bindVertexArray(this.r.empty); gl.disable(gl.DEPTH_TEST); gl.uniform3fv(u.eye, cam.eye); gl.uniformMatrix3fv(u.basis, false, cam.basis); gl.uniform2fv(u.fov, cam.fov); gl.uniform1f(u.time, this.t); gl.drawArrays(gl.TRIANGLES, 0, 3); }
  dispose() { }
}

/* ---------- controller ---------- */
const SCENES = { solar: Solar, threebody: ThreeBody, galaxies: Galaxies, blackhole: BlackHole };
class SpaceSim {
  constructor(canvas, o = {}) {
    this.canvas = canvas; this.o = o; this.fps = o.fps === undefined ? 30 : o.fps; this.power = o.power || 'low-power'; this.list = (o.scenes || []).filter(n => SCENES[n]); if (!this.list.length) this.list = Object.keys(SCENES); this.cycle = o.cycle !== false; this.speed = o.speed || 1; this.paused = false; this.clock = 0; this.q = 1; this.slow = 0; this.fast = 0; this.user = { y: 0, p: 0, z: 1, idle: 99 }; this.label = '';
    this.r = new Renderer(canvas, this.power); this.load(SCENES[o.scene] ? o.scene : this.list[0]);
    this.frame = this.frame.bind(this); this.lost = e => { e.preventDefault(); this.dead = true; }; this.back = () => { this.r = new Renderer(canvas, this.power); this.dead = false; this.load(this.name); };
    canvas.addEventListener('webglcontextlost', this.lost); canvas.addEventListener('webglcontextrestored', this.back);
  }
  load(name) { if (this.scene && !this.dead) this.scene.dispose(); this.name = name; this.scene = new SCENES[name](this.r); this.time = 0; this.fade = 0; this.want = null; this.scene.step(1e-4, 0); if (this.o.onScene) this.o.onScene(name); }
  setScene(name) { if (SCENES[name] && name !== this.name) { this.want = name; if (this.paused || !this.raf) { this.load(name); this.fade = 1; this.render(); } } else this.want = null; }
  next() { const k = this.list, n = k[(k.indexOf(this.want || this.name) + 1) % k.length]; if (n === this.name) this.want = n; else this.setScene(n); } // a lone scene restarts
  orbit(dx, dy) { const u = this.user; u.y -= dx; u.p += dy; u.idle = 0; if (this.paused) this.render(); }
  zoom(f) { const u = this.user; u.z = clamp(u.z * f, .35, 3); u.idle = 0; if (this.paused) this.render(); }
  start() { if (!this.raf) { this.last = 0; this.raf = requestAnimationFrame(this.frame); } }
  stop() { cancelAnimationFrame(this.raf); this.raf = 0; }
  frame(ms) {
    this.raf = requestAnimationFrame(this.frame); if (this.fps && this.last && ms - this.last < 1000 / this.fps - 3) return; const real = this.last ? (ms - this.last) / 1000 : 1 / 60; this.last = ms; if (this.dead || this.paused) return;
    // lower the internal resolution if the machine cannot hold the frame rate
    if (real < .25) { if (real > Math.max(.026, 1.3 / (this.fps || 60))) { this.slow++; this.fast = 0; } else { this.slow = Math.max(0, this.slow - .5); this.fast++; } if (this.slow > 45 && this.q > .45) { this.q *= .85; this.slow = 0; } if (this.fast > 1500 && this.q < 1) { this.q = Math.min(1, this.q * 1.1); this.fast = 0; } }
    this.tick(Math.min(real, .05)); this.render();
  }
  tick(real) {
    const dt = real * this.speed; this.clock += dt; this.time += dt; this.scene.step(dt, this.time);
    const u = this.user; u.idle += real; if (u.idle > 8) { const k = Math.exp(-real * .5); u.y = wrap(u.y) * k; u.p *= k; u.z = Math.pow(u.z, k); }
    if (!this.want && this.cycle && this.time > this.scene.duration) this.next();
    this.fade += real / (this.want ? -.9 : 1.6); if (this.want && this.fade <= 0) this.load(this.want); this.fade = clamp(this.fade, 0, 1);
  }
  render() {
    if (this.dead) return; const c = this.canvas, dpr = Math.min(root.devicePixelRatio || 1, this.o.maxScale || 2), W = Math.max(2, Math.round((c.clientWidth || innerWidth) * dpr)), H = Math.max(2, Math.round((c.clientHeight || innerHeight) * dpr));
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const s = this.scene, k = this.q * (s.scale || 1); this.r.resize(Math.max(2, Math.round(W * k)), Math.max(2, Math.round(H * k)));
    const m = s.cam, u = this.user, cam = camera(m.t, m.y + u.y, clamp(m.p + u.p, -1.5, 1.5), m.d * u.z, W / H);
    this.r.begin(); s.draw(cam, this.clock); this.r.end(ease(this.fade), this.clock, s.bloom);
    const l = s.title + '|' + s.detail(); if (l !== this.label) { this.label = l; if (this.o.onLabel) this.o.onLabel(...l.split('|')); }
  }
  destroy() { this.stop(); this.canvas.removeEventListener('webglcontextlost', this.lost); this.canvas.removeEventListener('webglcontextrestored', this.back); const e = this.r.gl.getExtension('WEBGL_lose_context'); if (e) e.loseContext(); }
}
SpaceSim.scenes = Object.keys(SCENES); SpaceSim._test = { lambert, propagate, planMission, helio, Rockets, PLANETS, orbit, ORBITS, startOrbit, advance };
root.SpaceSim = SpaceSim;
})(typeof window !== 'undefined' ? window : globalThis);
