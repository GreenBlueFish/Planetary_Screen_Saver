/* SpaceSim: a self-contained WebGL2 space simulation. No dependencies, no UI.
 *
 *   const sim = new SpaceSim(canvas, { scene: 'solar', cycle: true });
 *   sim.start();
 *
 * Load earth-map.js and planet-maps.js before this file for real planet maps.
 *
 * Options   scene    'solar' | 'asteroids' | 'threebody' | 'supernova' | 'pulsar' | 'galaxies' | 'voyager' | 'blackhole'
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
const VOL = `
uniform highp sampler3D nz; // 64^3 random values, repeating
float nt(vec3 p){vec3 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return texture(nz,(i+f+.5)/64.).r;}
float ft(vec3 p){return .5*nt(p)+.25*nt(p*2.03+7.1)+.125*nt(p*4.1+3.3)+.0625*nt(p*8.3+1.7);}
`;
const RAY = `
uniform vec3 eye; uniform mat3 basis; uniform vec2 fov; in vec2 uv; vec3 ray(){return normalize(basis*vec3((uv*2.-1.)*fov,-1.));}
`;
const SH = {
  // solid objects: vertex colour plus one instance record (position, scale / axis, angle / tint, seed)
  mesh: [HEAD + CAM + `
layout(location=0) in vec3 pos; layout(location=1) in vec3 nor; layout(location=2) in vec4 col;
layout(location=3) in vec4 i0; layout(location=4) in vec4 i1; layout(location=5) in vec4 i2;
out vec3 n,w,lp; out vec4 c; flat out vec4 ax; flat out float sd;
vec3 rot(vec3 v,vec4 a){float s=sin(a.w),k=cos(a.w);return v*k+cross(a.xyz,v)*s+a.xyz*dot(a.xyz,v)*(1.-k);}
void main(){lp=pos;n=rot(nor,i1);w=rot(pos*i0.w,i1)+i0.xyz;c=vec4(col.rgb*i2.rgb,col.a);ax=i1;sd=i2.w;gl_Position=toClip((view*vec4(w,1.)).xyz);}`,
  HEAD + VOL + `
uniform vec3 eye,sun,light,fill; uniform float bump; uniform vec2 fog; in vec3 n,w,lp; in vec4 c; flat in vec4 ax; flat in float sd; out vec4 o;
vec3 rot(vec3 v,vec4 a){float s=sin(a.w),k=cos(a.w);return v*k+cross(a.xyz,v)*s+a.xyz*dot(a.xyz,v)*(1.-k);}
float hf(vec3 p){return nt(p*5.)*.55+nt(p*12.)*.3+nt(p*29.)*.15;}
void main(){
  vec3 V=eye-w; float d=length(V); V/=d; vec3 N=normalize(n); if(dot(N,V)<0.)N=-N; vec3 col=c.rgb; float f=1.-smoothstep(fog.x,fog.y,d); if(f<=0.)discard;
  if(bump>0.){vec3 p=lp+sd; float e=.02,h=hf(p); vec3 g=rot(vec3(hf(p+vec3(e,0,0)),hf(p+vec3(0,e,0)),hf(p+vec3(0,0,e)))-h,ax)/e; g-=N*dot(g,N); N=normalize(N-g*.17*bump/(1.+pow(length(fwidth(lp))*20.,2.))); col*=.13+.42*h+.12*nt(p*2.); }
  float nl=dot(N,sun), day=max(nl,0.), m=c.a; vec3 H=normalize(sun+V); float sp=pow(max(dot(N,H),0.),mix(18.,90.,m))*m*step(0.,nl);
  vec3 R=reflect(-V,N); float env=.03+.05*pow(max(dot(R,normalize(vec3(.35,.8,.49))),0.),2.)+.6*pow(max(dot(R,sun),0.),12.);
  vec3 r=col*(light*day+fill*(1.+.8*dot(N,normalize(vec3(.82,-.2,.35)))+.35*dot(N,V)))+mix(vec3(1),col,step(.7,m))*(light*sp*.9+env*m*.5); r+=light*col*pow(1.-max(dot(N,V),0.),4.)*max(dot(-V,sun),0.)*smoothstep(-.35,.2,nl)*.8;
  o=vec4(r*f,f);
}`],

  sky: ['', HEAD + VOL + RAY + `
uniform float gain; out vec4 o;
void main(){vec3 d=ray(); float e=dot(d,normalize(vec3(.35,.8,.49))),b=exp(-e*e*16.),n=ft(d*3.1+1.),q=ft(d*7.+4.); float core=exp(-(1.-dot(d,normalize(vec3(.82,-.38,.03))))*2.6);
 float lane=smoothstep(.36,.6,ft(d*5.+vec3(e*9.,3.,1.)))*exp(-e*e*70.);
 float g=smoothstep(.22,.72,n)*(.45+1.1*q); vec3 c=vec3(.016,.017,.027)*b*(.2+1.8*g)+vec3(.105,.062,.036)*core*b*b*(.25+1.6*g); c*=1.-.92*lane; c+=vec3(.035,.005,.012)*pow(smoothstep(.5,.75,ft(d*4.3+9.)),2.)*b; o=vec4(c*gain,1);}`],

  nova: ['', HEAD + VOL + RAY + `
uniform float R,age; uniform vec3 seed; out vec4 o;
void main(){
  vec3 v=ray(); float M=R*1.3,b=dot(eye,v),h=b*b-dot(eye,eye)+M*M; if(h<0.)discard; h=sqrt(h); float t0=max(-b-h,0.),t1=-b+h; if(t1<0.)discard;
  const int N=46; float dt=(t1-t0)/float(N),t=t0+dt*fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5),a=1.; vec3 c=vec3(0); float hot=exp(-age/4.5),ds=dt/R;
  float thin=mix(.17,.1,smoothstep(0.,30.,age)), gain=(2.1+5.*hot)*mix(1.,.55,smoothstep(20.,55.,age))*smoothstep(0.,.5,age);
  for(int i=0;i<N;i++){vec3 q=(eye+v*t)/R; float r=length(q);
    if(r<1.3){float w=ft(q*2.1+seed),rr=r+(w-.47)*.42+(nt(q*6.+seed)-.5)*.07; float s=(rr-.74)/thin,shell=exp(-s*s);
     float n=ft(q*3.9+seed*1.7+.7*w),rd=pow(max(1.-abs(n-.47)*5.5,0.),3.),fine=nt(q*21.+seed);
     float den=shell*(.035+2.9*rd*rd*(.3+1.2*fine)+.5*rd*n), inner=exp(-r*r*9.)*.22+.05*exp(-pow((r-.45)/.22,2.))*max(n*3.-.9,0.);
     vec3 k=mix(vec3(.12,.75,.85),vec3(1.,.20,.13),smoothstep(.60,.80,rr)); k=mix(k,vec3(1.,.66,.26),smoothstep(.35,.9,rd)*.65); k=mix(k,vec3(1.,.82,.62),hot);
     vec3 em=k*den+mix(vec3(.25,.42,1.),vec3(1.,.8,.6),hot)*inner*.55; c+=a*em*ds*gain; a*=exp(-den*ds*1.1);} t+=dt;}
  o=vec4(c,(1.-a)*.8);
}`],

  pulsar: ['', HEAD + VOL + RAY + `
uniform float time,ph,tilt; out vec4 o;
void main(){
  vec3 v=ray(); float tc=-dot(eye,v),M=13.; vec3 c=vec3(0); const int N=60; float j=fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5);
  for(int i=0;i<N;i++){float s=(float(i)+j)/float(N)*2.-1.,g=s*(.12+.88*abs(s)),t=tc+M*g,dt=M*(.12+1.76*abs(s))*2./float(N); if(t<.05)continue;
    vec3 p=eye+v*t; float r=length(p); if(r<.3)continue; vec3 d=p/r; float a=ph-r*.13; vec3 m=vec3(sin(tilt)*cos(a),cos(tilt),-sin(tilt)*sin(a)); // the beam trails back because its light takes time to get out
    float k=dot(d,m),th=2.*(1.-abs(k)),fl=nt(vec3(p*1.1-m*sign(k)*time*5.)); float beam=(exp(-th/.0065)*1.5+exp(-th/.035)*.32)*(.45+1.1*fl)/(.35+r*.62)*exp(-r*.10);
    float q=length(p.xz),hh=p.y/(.10+.06*q),w=.5+.5*sin(q*2.6-time*1.5+3.*nt(vec3(p.xz*.5,time*.1))); float tor=exp(-hh*hh)*w*w*w*smoothstep(1.2,2.6,q)*exp(-q*.34)*(.4+1.2*nt(p*2.2));
    float n=ft(p*.33+5.),fil=pow(max(1.-abs(n-.47)*7.,0.),4.)*smoothstep(3.,7.,r)*smoothstep(13.,8.,r);
    c+=dt*(vec3(.40,.66,1.)*beam*2.3+vec3(.36,.42,1.)*tor*.42+mix(vec3(.75,.16,.24),vec3(.15,.5,.6),smoothstep(6.,10.,r))*fil*.011);}
  o=vec4(c,0);
}`],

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
 float f=exp(-d*4.5)*(1.-d*d);o=vec4(c.rgb*c.a*max(f,0.),0.);}`],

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
    this.lineBuf = this.lineVao(); this.rt = null; this.ms = null; this.maxMs = Math.min(4, gl.getParameter(gl.MAX_SAMPLES) || 0); this.makeNoise();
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
  makeNoise() {
    const gl = this.gl, t = gl.createTexture(), d = new Uint8Array(64 ** 3); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 256;
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_3D, t); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, 64, 64, 64, 0, gl.RED, gl.UNSIGNED_BYTE, d); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR); gl.activeTexture(gl.TEXTURE0);
  }
  multisample(w, h) { // antialiased target for scenes with solid models
    const gl = this.gl, m = this.ms; if (m && m.w === w && m.h === h) return m.ok; if (m) { gl.deleteFramebuffer(m.fb); gl.deleteRenderbuffer(m.c); gl.deleteRenderbuffer(m.d); }
    const fb = gl.createFramebuffer(), c = gl.createRenderbuffer(), d = gl.createRenderbuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.bindRenderbuffer(gl.RENDERBUFFER, c); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.maxMs, this.hdr ? gl.RGBA16F : gl.RGBA8, w, h); gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, c);
    gl.bindRenderbuffer(gl.RENDERBUFFER, d); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.maxMs, gl.DEPTH_COMPONENT24, w, h); gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, d);
    const ok = this.maxMs > 1 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE; this.ms = { fb, c, d, w, h, ok }; return ok;
  }
  full(name, cam, vals) { // a shader over the whole screen, given the camera ray
    const gl = this.gl, u = this.use(name); gl.bindVertexArray(this.empty); gl.disable(gl.DEPTH_TEST); gl.uniform3fv(u.eye, cam.eye); gl.uniformMatrix3fv(u.basis, false, cam.basis); gl.uniform2fv(u.fov, cam.fov); gl.uniform1i(u.nz, 2);
    for (const k in vals) if (u[k]) { if (vals[k].length) gl.uniform3fv(u[k], vals[k]); else gl.uniform1f(u[k], vals[k]); } gl.drawArrays(gl.TRIANGLES, 0, 3); gl.enable(gl.DEPTH_TEST);
  }
  mesh(g, max) {
    const gl = this.gl, vao = gl.createVertexArray(), b = [gl.createBuffer(), gl.createBuffer(), gl.createBuffer()], inst = new Float32Array(max * 12); gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, b[0]); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(g.v), gl.STATIC_DRAW); [[0, 3, 0], [1, 3, 12], [2, 4, 24]].forEach(([i, n, o]) => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, 40, o); });
    gl.bindBuffer(gl.ARRAY_BUFFER, b[1]); gl.bufferData(gl.ARRAY_BUFFER, inst, gl.DYNAMIC_DRAW); for (let i = 0; i < 3; i++) { gl.enableVertexAttribArray(3 + i); gl.vertexAttribPointer(3 + i, 4, gl.FLOAT, false, 48, i * 16); gl.vertexAttribDivisor(3 + i, 1); }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b[2]); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(g.i), gl.STATIC_DRAW); gl.bindVertexArray(null); return { vao, b, n: g.i.length, inst, max, k: 0 };
  }
  freeMesh(m) { const gl = this.gl; gl.deleteVertexArray(m.vao); m.b.forEach(b => gl.deleteBuffer(b)); }
  drawMesh(cam, m, count, o) {
    if (!count) return; const gl = this.gl, u = this.use('mesh', cam); gl.bindVertexArray(m.vao); gl.bindBuffer(gl.ARRAY_BUFFER, m.b[1]); gl.bufferSubData(gl.ARRAY_BUFFER, 0, m.inst.subarray(0, count * 12));
    gl.uniform3fv(u.eye, cam.eye); gl.uniform3fv(u.sun, o.sun); gl.uniform3fv(u.light, o.light); gl.uniform3fv(u.fill, o.fill); gl.uniform1f(u.bump, o.bump); gl.uniform2fv(u.fog, o.fog); gl.uniform1i(u.nz, 2);
    gl.drawElementsInstanced(gl.TRIANGLES, m.n, gl.UNSIGNED_SHORT, 0, count);
  }
  use(name, cam) {
    const gl = this.gl, { p, u } = this.p[name]; gl.useProgram(p);
    if (cam && u.view) { gl.uniformMatrix4fv(u.view, false, cam.view); gl.uniform4fv(u.proj, cam.proj); }
    return u;
  }
  begin(msaa) {
    const gl = this.gl, t = this.rt[0]; this.multi = msaa && this.multisample(t.w, t.h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.multi ? this.ms.fb : t.fb); gl.viewport(0, 0, t.w, t.h);
    gl.depthMask(true); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
  }
  end(fade, time, bloom) {
    const gl = this.gl, rt = this.rt; gl.bindVertexArray(this.empty);
    if (this.multi) { gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.ms.fb); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, rt[0].fb); gl.blitFramebuffer(0, 0, rt[0].w, rt[0].h, 0, 0, rt[0].w, rt[0].h, gl.COLOR_BUFFER_BIT, gl.NEAREST); }
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.activeTexture(gl.TEXTURE0);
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
class Rockets { // one rocket at a time: it lands and disappears before the next one leaves
  constructor(S) {
    this.S = S; this.k = null; this.pause = 0; this.waited = 0; this.next = null; this.news = ''; this.clock = 0; this.counts = { Earth: 0, Moon: 0, Mars: 0 };
    this.P = Object.fromEntries(S.planets.map(p => [p.name, p])); this.P.Moon = S.moons[0]; this.L = new Lines(1400); this.H = new Lines(8); this.cloud = S.r.cloud(2, new Float32Array(10));
  }
  get flying() { return !!this.k; }
  say(names) { const n = names.map(x => x === 'Moon' ? 'the Moon' : x); this.news = 'rocket from ' + n[0] + ' to ' + n[n.length - 1] + (n.length > 2 ? ', slingshot past ' + n[1] : ''); this.counts[names[0]]++; }
  // Between planets. The whole path is worked out at launch, and the ship then follows exactly the line that is drawn.
  fly(names, limit, outer) {
    const P = this.P, S = this.S, moon = names[0] === 'Moon', at = moon ? ['Earth', ...names.slice(1)] : names, m = planMission(at.map(n => P[n]), S.jd, limit); if (!m) return false;
    const legs = m.legs, t0 = S.jd, t1 = legs[legs.length - 1].tb; if (t1 - t0 > 4200) return false;
    const N = 640, A = P[at[0]], B = P[at[at.length - 1]], by = at[2] && P[at[1]], off = moon ? V.sub(P.Moon.pos, P.Earth.pos) : [0, 0, 0], Ra = P[names[0]].R, base = [], times = []; let side = null, mid = 0;
    if (by) { const w = V.sub(legs[1].v, legs[0].end); side = V.unit([-w[0], -w[2], w[1]]); mid = Math.round((legs[0].tb - t0) / (t1 - t0) * N); } // pass on the outside of the bend
    for (let i = 0; i <= N; i++) { const t = mix(t0, t1, clamp(i / N, 1e-5, 1 - 1e-5)), l = legs[1] && t > legs[1].ta ? legs[1] : legs[0]; times.push(t); base.push(toDraw(propagate(l.r, l.v, t - l.ta))); }
    // leave and arrive at the surface, straight along the way the ship is heading
    const ends = (p, R, idx) => { const rel = idx.map(i => V.sub(base[i], toDraw(helio(p, times[i])))), far = rel.find(d => V.len(d) > 3 * R) || rel[rel.length - 1], dir = V.unit(far); return idx.map((_, n) => V.add([0, 0, 0], dir, R * Math.exp(-V.len(rel[n]) / (2.5 * R)))); };
    const up = base.map((_, i) => i), out = ends(A, Ra, up), inn = ends(B, B.R, up.slice().reverse()).reverse(), start = off; const F = new Float64Array(3 * N + 3);
    base.forEach((p, i) => { const d = V.sub(base[i], base[0]), w = moon ? Math.exp(-V.dot(d, d) / 9) : 0; for (let c = 0; c < 3; c++) F[i * 3 + c] = p[c] + out[i][c] + inn[i][c] + start[c] * w; });
    const relax = (n, lo, hi, wt) => { const W = Float64Array.from({ length: hi - lo }, (_, i) => wt(i + lo)); for (; n--;) for (let c = 0; c < 3; c++) { let a = F[(lo - 1) * 3 + c]; for (let i = lo; i < hi; i++) { const q = F[i * 3 + c]; F[i * 3 + c] = q + W[i - lo] * ((a + F[i * 3 + 3 + c]) / 2 - q); a = q; } } }; // gentle smoothing
    relax(60, 1, N, () => .5); const lo = Math.max(1, mid - 90), hi = Math.min(N, mid + 90);
    if (by) { // round the corner where the two arcs meet, then widen the pass until it clears the planet
      relax(260, lo, hi, i => .5 * Math.cos((i - mid) / 90 * Math.PI / 2) ** 2); const at = []; for (let i = lo; i < hi; i++) at.push(toDraw(helio(by, times[i])));
      const add = q => { for (let i = 1; i < N; i++) { const g = q * Math.exp(-(((i - mid) / 70) ** 2)) * Math.min(1, i / 20, (N - i) / 20); for (let c = 0; c < 3; c++) F[i * 3 + c] += side[c] * g; } };
      for (let n = 0; n < 40; n++) { let near = 1e9; for (let i = lo; i < hi; i++) { const b = at[i - lo]; near = Math.min(near, Math.hypot(F[i * 3] - b[0], F[i * 3 + 1] - b[1], F[i * 3 + 2] - b[2])); } if (near > 1.35 * by.R) break; add(.25 * by.R); }
    }
    const pts = base.map((_, i) => [F[i * 3], F[i * 3 + 1], F[i * 3 + 2]]);
    this.k = { names, t0, t1, pts, N, sling: !!by, rate: clamp((t1 - t0) / (outer ? 42 : 24), 4, 80), land: 0 }; this.say(names); return true;
  }
  hop(from) { const to = from === 'Moon' ? 'Earth' : 'Moon'; this.k = { names: [from, to], from: this.P[from], to: this.P[to], s: 0, T: 10, turn: Math.random() < .5 ? 1 : -1, land: 0 }; this.say(this.k.names); }
  // Earth and Moon: one plain arc, drawn by eye because the Moon is shown far closer than it really is. No trail.
  hopAt(k, s) { const A = k.from.pos, B = k.to.pos, d = V.sub(B, A), L = V.len(d), f = V.unit(d), g = V.unit(V.cross([0, 1, 0], f)), u = ease(s) * .75 + s * .25, a = V.unit(V.add(f, g, .9 * k.turn)), b = V.unit(V.add([-f[0], -f[1], -f[2]], g, .9 * k.turn)), p0 = V.add(A, a, k.from.R), p3 = V.add(B, b, k.to.R), p1 = V.add(p0, a, L * .3), p2 = V.add(p3, b, L * .3), v = 1 - u; return [0, 1, 2].map(i => v * v * v * p0[i] + 3 * v * v * u * p1[i] + 3 * v * u * u * p2[i] + u * u * u * p3[i]); }
  step(dt, shot, st) {
    this.clock += dt; const k = this.k;
    if (k) {
      if (k.pts) { const x = clamp((this.S.jd - k.t0) / (k.t1 - k.t0), 0, 1) * k.N, i = Math.min(k.N - 1, Math.floor(x)); k.at = x; k.pos = V.add(k.pts[i], V.sub(k.pts[i + 1], k.pts[i]), x - i); k.dir = V.unit(V.sub(k.pts[i + 1], k.pts[i])); if (x >= k.N) k.land += dt; }
      else { k.s = Math.min(1, k.s + dt / k.T); k.pos = this.hopAt(k, k.s); k.dir = V.unit(V.sub(this.hopAt(k, Math.min(1, k.s + .004)), this.hopAt(k, Math.max(0, k.s - .004)))); if (k.s >= 1) k.land += dt; }
      if (k.land > (k.pts ? 2 : .4)) { this.k = null; this.pause = 1.5; this.news = ''; this.waited = 0; } return;
    }
    if ((this.pause -= dt) > 0 || st < 6) return;
    if (shot.on === 'Earth') { if (shot.secs - st > 11) this.hop(Math.random() < .9 ? 'Earth' : 'Moon'); return; }
    if (!shot.fly || this.S.flown) return;
    // wide view: choose who launches, then let the days run until the planets line up
    this.waited += dt; this.pause = .3; const x = Math.random(), outer = shot.fly === 'outer'; if (!this.next) this.next = outer || x < .9 ? 'Earth' : x < .96 ? 'Moon' : 'Mars';
    const late = this.waited > 11, any = a => a[Math.floor(rnd(a.length))]; let r, lim;
    if (this.next === 'Mars') { r = ['Mars', 'Earth']; lim = late ? 60 : 9; } else if (this.next === 'Moon') { r = ['Moon', 'Mars']; lim = late ? 14 : 7; }
    else if (outer) { r = late ? ['Earth', 'Jupiter'] : ['Earth', 'Jupiter', any(['Saturn', 'Saturn', 'Uranus'])]; lim = late ? 14 : 10.5; } else { r = any([['Earth', 'Mars'], ['Earth', 'Venus', 'Mars'], ['Earth', 'Venus', 'Mars']]); lim = r.length > 2 ? 10.5 : late ? 14 : 6; if (r.length > 2 && late) r = ['Earth', 'Mars'], lim = 14; }
    if (this.fly(r, lim, outer)) { this.next = null; this.S.flown = true; }
  }
  draw(cam) {
    const k = this.k; if (!k || !k.pos) return; const L = this.L, H = this.H, C = this.cloud, r = this.S.r; L.clear(); H.clear(); C.look.fill(0);
    if (k.pts) { // flown part bright, the rest of the plan faint and dashed
      const c = k.sling ? [1, .5, .95] : [1, .78, .4], fade = 1 - clamp(k.land / 2, 0, 1), n = Math.floor(k.at); let run = 0; for (let i = 0; i <= n; i++) L.add(...k.pts[i], ...c, .6 * fade); L.add(...k.pos, ...c, .6 * fade); L.cut();
      for (let i = n + 1; i <= k.N; i++) { run += V.len(V.sub(k.pts[i], k.pts[i - 1])); if (run % 1.2 > .6) L.cut(); else L.add(...k.pts[i], ...c, .22); } L.cut(); r.drawLines(cam, L, 1.7); }
    const v = 1 - clamp(k.land / .4, 0, 1); if (v <= 0) return; const p = k.pos, d = k.dir, z = Math.max(.03, V.len(V.sub(cam.eye, p)) * .0045), s = k.pts ? k.at / k.N : k.s, burn = Math.min(s, 1 - s) < (k.pts ? .03 : .16) ? 1 : .25, fl = burn * (.85 + .15 * Math.sin(this.clock * 40));
    H.add(p[0] - d[0] * z, p[1] - d[1] * z, p[2] - d[2] * z, .75, .8, .9, 1.1 * v); H.add(p[0] + d[0] * z, p[1] + d[1] * z, p[2] + d[2] * z, 1, 1, 1, 1.6 * v); H.cut();
    C.pos.set(V.add(p, d, -z * 1.6), 0); C.look.set([z * (2.2 + 3.2 * fl), 1, .55, .18, 2.2 * fl * v], 0); C.pos.set(p, 3); C.look.set([z * 2.4, .85, .92, 1, .8 * v], 5); r.drawCloud(cam, C, true); r.drawLines(cam, H, 3.4);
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
      { dist: 62, pitch: .5, yaw: .4, rate: .02, days: 9, secs: 24, fly: 'inner' },
      { on: 'Earth', dist: 5.2, pitch: .3, off: .6, rate: .03, days: .15, secs: 31 },
      { on: 'Saturn', dist: 9.5, pitch: .3, off: .75, rate: .02, days: .5, secs: 20 },
      { dist: 30, pitch: .24, yaw: 2.4, rate: .03, days: 6, secs: 22, fly: 'inner' },
      { on: 'Jupiter', dist: 9, pitch: .1, off: -.8, rate: .022, days: .4, secs: 20 },
      { dist: 118, pitch: .85, yaw: 4, rate: .02, days: 30, secs: 24, fly: 'outer' },
      { on: 'Earth', dist: 3.4, pitch: .16, off: .75, rate: .02, days: .15, secs: 31 },
      { on: 'Mars', dist: 3, pitch: .12, off: -.8, rate: .025, days: .2, secs: 16 },
      { on: 'Neptune', dist: 5.5, pitch: .1, off: .9, rate: .02, days: 2, secs: 16 }
    ];
    this.duration = Infinity; this.rate = this.shots[0].days; this.heldFor = 0; this.flown = false; this.i = 0; this.st = 0; this.place(); this.rockets = new Rockets(this);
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
  aim(s) { // pick the camera side with no other planet in the way
    const p = this.planets.find(q => q.name === s.on), y0 = Math.atan2(-p.pos[0], -p.pos[2]); let best = -1;
    for (const o of [s.off, -s.off, s.off * 1.5, -s.off * 1.5]) {
      const y = y0 + o + s.rate * s.secs / 2, c = Math.cos(s.pitch), f = [c * Math.sin(y), Math.sin(s.pitch), c * Math.cos(y)], e = V.add(p.pos, f, s.dist); let clear = 1.2;
      for (const q of [this.sun, ...this.planets]) if (q !== p) { const d = V.sub(q.pos, e), l = V.len(d); if (l < s.dist * 1.15) clear = Math.min(clear, Math.acos(clamp(-V.dot(d, f) / l, -1, 1)) - Math.asin(Math.min(1, q.R * 1.2 / l))); }
      if (clear > best + .05) { best = clear; s.use = o; } }
  }
  shot(s, t, out) {
    const p = s.on && this.planets.find(q => q.name === s.on); let yaw = s.yaw;
    if (p) yaw = Math.atan2(-p.pos[0], -p.pos[2]) + (s.use || s.off);
    out.t = p ? p.pos : [0, 0, 0]; out.y = yaw + s.rate * t; out.p = s.pitch + .04 * Math.sin(t * .13); out.d = s.dist * (1 - .1 * Math.min(1, t / s.secs)); return out;
  }
  step(dt, time) {
    this.st += dt; const S = this.shots; let s = S[this.i];
    if (this.st > s.secs && !this.rockets.flying) { // a shot waits for its rocket to land
      this.heldFor = this.st; this.st = 0; this.flown = false; this.i = (this.i + 1) % S.length; s = S[this.i]; if (s.on) this.aim(s); if (!this.i) this.duration = 0; } // the tour is over
    const prev = S[(this.i + S.length - 1) % S.length], first = time < S[0].secs && this.i === 0, k = first ? 1 : ease(clamp(this.st / 7, 0, 1));
    const go = this.rockets.k, want = go && go.pts ? go.rate : s.fly && !this.flown && this.st > 6 ? Math.max(s.days, 20) : s.days; this.rate += (want - this.rate) * (1 - Math.exp(-dt * 1.3)); this.jd += dt * this.rate; this.moonT += dt * .35;
    for (const p of this.planets) p.spin += dt * (p.name === 'Venus' ? -.02 : p.kind === 2 ? .12 : .07);
    this.place(); this.rockets.step(dt, s, this.st);
    const a = this.shot(prev, (this.heldFor || prev.secs) + this.st, {}), b = this.shot(s, this.st, {});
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

/* ---------- meshes ---------- */
const lattice = new Float32Array(32768); { let s = 1234567; for (let i = 0; i < 32768; i++) { s = Math.imul(s ^ s >>> 15, 2246822519) + 1 | 0; lattice[i] = (s >>> 0) / 4294967296; } }
function noise3(x, y, z) { // smooth value noise, repeats every 32 units
  const X = Math.floor(x), Y = Math.floor(y), Z = Math.floor(z), f = t => t * t * (3 - 2 * t), u = f(x - X), v = f(y - Y), w = f(z - Z), g = (a, b, c) => lattice[(X + a & 31) + (Y + b & 31) * 32 + (Z + c & 31) * 1024];
  return mix(mix(mix(g(0, 0, 0), g(1, 0, 0), u), mix(g(0, 1, 0), g(1, 1, 0), u), v), mix(mix(g(0, 0, 1), g(1, 0, 1), u), mix(g(0, 1, 1), g(1, 1, 1), u), v), w);
}
const fbm3 = (x, y, z) => { let a = .5, s = 0; for (let i = 0; i < 5; i++) { s += a * noise3(x, y, z); x = x * 2.03 + 7.1; y = y * 2.03 + 3.7; z = z * 2.03 + 5.3; a *= .5; } return s; };
function icosphere(level) {
  const t = (1 + Math.sqrt(5)) / 2, P = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]].map(V.unit);
  let F = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  for (; level--;) { const M = new Map(), m = (a, b) => { const k = a < b ? a * 65536 + b : b * 65536 + a; if (!M.has(k)) { M.set(k, P.length); P.push(V.unit(V.add(P[a], P[b]))); } return M.get(k); }; F = F.flatMap(([a, b, c]) => { const x = m(a, b), y = m(b, c), z = m(c, a); return [[a, x, z], [b, y, x], [c, z, y], [x, y, z]]; }); }
  return { P, F };
}
function rock(seed, level) { // a lumpy, cratered boulder about one unit across its radius
  let s = seed * 9301 + 49297; const r = () => (s = (s * 9301 + 49297) % 233280) / 233280, { P, F } = icosphere(level), o = r() * 20, ax = [1, .62 + r() * .3, .7 + r() * .28];
  const pits = Array.from({ length: 22 }, () => [V.unit([r() - .5, r() - .5, r() - .5]), .12 + .45 * r() ** 2.2]);
  const Q = P.map(d => { let h = .72 + .75 * (fbm3(d[0] * 1.3 + o, d[1] * 1.3 + o, d[2] * 1.3) - .22) + .12 * (Math.abs(noise3(d[0] * 4 + o, d[1] * 4, d[2] * 4) - .5) - .25);
    for (const [c, w] of pits) { const q = Math.acos(clamp(V.dot(c, d), -1, 1)) / w; if (q < 1.5) h += w * (q < 1 ? .42 * (q * q - 1) + .1 * q ** 6 : .1 * ((1.5 - q) * 2) ** 2); } return [d[0] * h * ax[0], d[1] * h * ax[1], d[2] * h * ax[2]]; });
  const N = Q.map(() => [0, 0, 0]); for (const [a, b, c] of F) { const n = V.cross(V.sub(Q[b], Q[a]), V.sub(Q[c], Q[a])); for (const i of [a, b, c]) for (let k = 0; k < 3; k++) N[i][k] += n[k]; }
  return { v: Q.flatMap((q, i) => [...q, ...V.unit(N[i]), 1, 1, 1, .08]), i: F.flat() };
}
class Build { // collects simple solids into one mesh
  constructor() { this.v = []; this.i = []; this.n = 0; }
  vert(p, n, c) { this.v.push(...p, ...n, ...c); return this.n++; }
  tube(a, b, r1, r2, c, seg = 10) {
    const d = V.unit(V.sub(b, a)), u = V.unit(V.cross(Math.abs(d[1]) > .9 ? [1, 0, 0] : [0, 1, 0], d)), w = V.cross(d, u), at = (o, r, t) => o.map((x, k) => x + (u[k] * Math.cos(t) + w[k] * Math.sin(t)) * r), s = this.n;
    for (let j = 0; j <= seg; j++) { const t = j / seg * TAU, n = at([0, 0, 0], 1, t); this.vert(at(a, r1, t), n, c); this.vert(at(b, r2, t), n, c); if (j) { const k = s + j * 2; this.i.push(k - 2, k, k - 1, k - 1, k, k + 1); } }
    for (const [o, r, n] of [[a, r1, d.map(x => -x)], [b, r2, d]]) { const m = this.vert(o, n, c); for (let j = 0; j <= seg; j++) { const k = this.vert(at(o, r, j / seg * TAU), n, c); if (j) this.i.push(m, k - 1, k); } } return this;
  }
  box(o, s, c) { for (let k = 0; k < 3; k++) for (const g of [-1, 1]) { const n = [0, 0, 0]; n[k] = g; const a = (k + 1) % 3, b = (k + 2) % 3, q = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => { const p = o.slice(); p[k] += g * s[k] / 2; p[a] += x * s[a] / 2; p[b] += y * s[b] / 2; return this.vert(p, n, c); }); this.i.push(q[0], q[1], q[2], q[0], q[2], q[3]); } return this; }
  lathe(prof, y0, c, seg = 64) { const s = this.n, m = prof.length; for (let j = 0; j <= seg; j++) { const t = j / seg * TAU; prof.forEach(([r, y], k) => { const A = prof[Math.max(0, k - 1)], B = prof[Math.min(m - 1, k + 1)], n = V.unit([(B[1] - A[1]) * Math.cos(t), -(B[0] - A[0]), (B[1] - A[1]) * Math.sin(t)]); this.vert([r * Math.cos(t), y0 + y, r * Math.sin(t)], n, c); if (j && k) { const e = s + j * m + k; this.i.push(e - m - 1, e - m, e - 1, e - 1, e - m, e); } }); } return this; }
  truss(a, b, w, bays, c) { const d = V.unit(V.sub(b, a)), u = V.unit(V.cross(Math.abs(d[1]) > .9 ? [1, 0, 0] : [0, 1, 0], d)), x = V.cross(d, u), p = (i, k) => { const t = k * TAU / 3, o = a.map((q, j) => mix(q, b[j], i / bays)); return o.map((q, j) => q + (u[j] * Math.cos(t) + x[j] * Math.sin(t)) * w); }; for (let k = 0; k < 3; k++) { this.tube(p(0, k), p(bays, k), w * .11, w * .11, c, 5); for (let i = 0; i < bays; i++) { this.tube(p(i, k), p(i + 1, (k + 1) % 3), w * .055, w * .055, c, 4); this.tube(p(i, k), p(i, (k + 1) % 3), w * .055, w * .055, c, 4); } } return this; }
}

/* ---------- scene: asteroid field ---------- */
class Asteroids {
  constructor(r) {
    this.r = r; this.title = 'Asteroid field'; this.bloom = .13; this.duration = 75; this.t = 0; this.msaa = true; this.scale = .85; this.far = 230; this.z = 0;
    this.shapes = Array.from({ length: 6 }, (_, i) => [5, 3, 1].map(l => r.mesh(rock(i + 1, l), 900)));
    this.sun = V.unit([-.86, .34, -.38]); const n = 2600; this.rocks = Array.from({ length: n }, (_, i) => {
      const R = i < 26 ? rnd(3.5, 9) : Math.min(3.4, .13 * Math.pow(1 - Math.random() * .9985, -.55)), a = rnd(TAU), d = Math.sqrt(Math.random()) * 92, m = R * 1.5 + 1.7, k = rnd(.62, 1);
      return { R, x: Math.cos(a) * (d + m), y: Math.sin(a) * (d * .5 + m), z: rnd(this.far), s: i % 6, ax: V.unit([gauss(), gauss(), gauss()]), w: gauss() * .35 / Math.sqrt(R + .3), ph: rnd(TAU), c: [k, k * rnd(.88, .97), k * rnd(.76, .92)], sd: rnd(40) }; });
    const q = this.nd = 2400, look = new Float32Array(q * 5); this.dust = r.cloud(q, look); this.dp = Float32Array.from({ length: q * 3 }, (_, i) => i % 3 === 2 ? rnd(70) : gauss() * 11);
    for (let i = 0; i < q; i++) look.set([rnd(.012, .045), 1, .86, .7, rnd(.2, .7)], i * 5);
    this.giant = { pos: [0, 0, 0], R: 420, kind: 2, ring: 1, c1: [.62, .46, .36], c2: [.36, .26, .3], c3: [.86, .72, .56], atmo: [.2, .13, .1], seed: 77, tilt: .42, spin: 0 };
    this.star = r.cloud(1, new Float32Array([330, 1, .86, .66, 3.2]));
  }
  path(z) { return [Math.sin(z * .011) * 9 + Math.sin(z * .027) * 2.5, Math.sin(z * .0083 + 1) * 5]; }
  step(dt) {
    this.t += dt; this.z += dt * (8.5 + 2.5 * Math.sin(this.t * .13)); const z = this.z, [x, y] = this.path(z), [a, b] = this.path(z + 26), f = V.unit([a - x, b - y, -26]), D = 5, yaw = Math.atan2(-f[0], -f[2]), pitch = Math.asin(-f[1]);
    this.eye = [x, y, 0]; this.cam = { t: V.add(this.eye, f, D), y: yaw + .22 * Math.sin(this.t * .09), p: pitch + .07 * Math.sin(this.t * .07), d: D }; // the world slides past; the camera stays near the origin
    const P = this.dust.pos, L = 70; for (let i = 0; i < this.nd; i++) { const w = ((this.dp[i * 3 + 2] - z) % L + L) % L, q = this.path(z + L - w - 6); P[i * 3] = q[0] + this.dp[i * 3]; P[i * 3 + 1] = q[1] + this.dp[i * 3 + 1] * .7; P[i * 3 + 2] = -(L - w - 6); }
    this.giant.pos = [x + 560, y - 90, -1500]; this.star.pos.set(V.add(this.eye, this.sun, 2400)); this.giant.spin += dt * .01;
  }
  detail() { return 'Flying through at close range; real belts are far emptier'; }
  draw(cam, time) {
    const r = this.r, F = this.far; r.full('sky', cam, { gain: .8 }); r.drawCloud(cam, r.stars, false, true); r.drawCloud(cam, this.star);
    const L = V.add(this.giant.pos, this.sun, 1e5); r.drawBody(cam, this.giant, L, time); r.drawRing(cam, this.giant, L);
    const lists = this.shapes.map(s => s.map(m => (m.k = 0, m))), e = cam.eye, B = cam.basis, H = r.rt[0].h * cam.proj[1] * .5;
    for (const k of this.rocks) {
      const ahead = ((k.z - this.z) % F + F) % F - 14, q = this.path(this.z + ahead), X = q[0] + k.x, Y = q[1] + k.y, Z = -ahead, dx = X - e[0], dy = Y - e[1], dz = Z - e[2], dep = -(dx * B[6] + dy * B[7] + dz * B[8]); if (dep < -k.R * 1.5) continue;
      const d = Math.hypot(dx, dy, dz), px = k.R * H / Math.max(d, .5); if (px < .5) continue; const m = lists[k.s][px > 90 ? 0 : px > 14 ? 1 : 2]; if (m.k >= m.max) continue;
      m.inst.set([X, Y, Z, k.R, k.ax[0], k.ax[1], k.ax[2], k.ph + k.w * this.t, k.c[0], k.c[1], k.c[2], k.sd], m.k++ * 12);
    }
    for (const s of lists) for (const m of s) r.drawMesh(cam, m, m.k, { sun: this.sun, light: [3.5, 3.05, 2.5], fill: [.02, .024, .036], bump: 1, fog: [F * .78, F * .93] });
    r.drawCloud(cam, this.dust);
  }
  dispose() { this.shapes.flat().forEach(m => this.r.freeMesh(m)); this.r.freeCloud(this.dust); this.r.freeCloud(this.star); }
}

/* ---------- scene: supernova ---------- */
class Supernova {
  constructor(r) {
    this.r = r; this.title = 'Supernova'; this.duration = 72; this.t = 0; this.yaw = rnd(TAU); this.scale = .7; this.bloom = .16; this.boom = 13; this.off = [rnd(9), rnd(9), rnd(9)];
    const n = this.n = 9000, look = new Float32Array(n * 5); this.cloud = r.cloud(n, look); this.dir = new Float32Array(n * 4); // knots thrown out along streamers
    const jets = Array.from({ length: 170 }, () => V.unit([gauss(), gauss(), gauss()])); for (let i = 0; i < n; i++) { const j = jets[Math.floor(Math.random() ** 1.4 * 170)], s = .035 + .16 * Math.random() ** 2, d = V.unit([j[0] + gauss() * s, j[1] + gauss() * s, j[2] + gauss() * s]); this.dir.set([...d, .5 + .72 * Math.random() ** .7], i * 4); const h = Math.random(); look.set([rnd(.03, .085), ...(h < .5 ? [1, .42, .2] : h < .8 ? [1, .8, .5] : [.4, .8, 1]), 0], i * 5); }
    this.base = look.slice(); this.star = { pos: [0, 0, 0], R: 2, kind: 0, c1: [2.6, .95, .3], c2: [1.5, .3, .06], seed: 3 }; this.glow = r.cloud(2, new Float32Array(10));
  }
  step(dt, time) {
    this.t += dt; this.yaw += dt * .035; const a = this.t - this.boom, s = this.star, g = this.glow.look;
    this.age = Math.max(0, a); this.R = 9.5 * (1 - Math.exp(-this.age / 15)) + this.age * .05 + .01;
    if (a < 0) { const sink = clamp((a + .9) / .9, 0, 1), pulse = 1 + .035 * Math.sin(this.t * 1.7) + .02 * Math.sin(this.t * 4.1); s.R = 2 * pulse * (1 - .82 * sink ** 2); const h = 1 + sink * 1.5; s.c1 = [2.6 * h, .95 + sink * 3, .3 + sink * 4]; s.c2 = [1.5 * h, .3 + sink * 2, .06 + sink * 3]; }
    const flash = a < 0 ? 0 : (1 - Math.exp(-a / .12)) * Math.exp(-a / 2.6), P = this.cloud.pos, L = this.cloud.look, D = this.dir, R = this.R, fade = a < 0 ? 0 : .8 * Math.exp(-a / 26) * clamp(a * 1.4, 0, 1), hot = Math.exp(-this.age / 5);
    for (let i = 0; i < this.n; i++) { const q = i * 4, k = D[q + 3] * R; P[i * 3] = D[q] * k; P[i * 3 + 1] = D[q + 1] * k; P[i * 3 + 2] = D[q + 2] * k; const j = i * 5; L[j + 1] = mix(this.base[j + 1], 1, hot); L[j + 2] = mix(this.base[j + 2], .9, hot); L[j + 3] = mix(this.base[j + 3], .75, hot); L[j + 4] = fade * (.35 + .65 * ((i * .618) % 1)); }
    g.set([a < 0 ? s.R * 5 : 6 + 34 * flash, 1, a < 0 ? .4 : .88, a < 0 ? .15 : .75, a < 0 ? .22 : 3.2 * flash], 0); g.set([a < 0 ? .01 : .55, .65, .8, 1, a < 1 ? 0 : clamp((a - 5) / 6, 0, 1) * 1.6], 5);
    this.cam = { t: [0, 0, 0], y: this.yaw, p: .22 + .16 * Math.sin(this.t * .07), d: a < 0 ? 11 - this.t * .12 : mix(9.4, 25, ease(clamp(a / 24, 0, 1))) };
  }
  detail() { const a = this.t - this.boom; return a < -.9 ? 'A dying red supergiant' : a < 1.5 ? 'The core collapses' : a < 26 ? 'The outer layers blow away' : 'The remnant, with a neutron star left at the center'; }
  draw(cam, time) {
    const r = this.r, a = this.age; r.full('sky', cam, { gain: .7 }); r.drawCloud(cam, r.stars, false, true); if (this.t < this.boom) r.drawBody(cam, this.star, [0, 9, 0], time * 2);
    if (a > 0) { r.full('nova', cam, { R: this.R, age: a, seed: this.off }); r.drawCloud(cam, this.cloud, true); } r.drawCloud(cam, this.glow, true);
  }
  dispose() { this.r.freeCloud(this.cloud); this.r.freeCloud(this.glow); }
}

/* ---------- scene: pulsar ---------- */
class Pulsar {
  constructor(r) { this.r = r; this.title = 'Pulsar'; this.duration = 60; this.t = 0; this.yaw = rnd(TAU); this.scale = .7; this.bloom = .17; this.tilt = .86; this.L = new Lines(36 * 52); this.star = { pos: [0, 0, 0], R: .34, kind: 0, c1: [2.4, 3.2, 4.6], c2: [1.3, 2, 3.6], seed: 1, spin: 0 }; this.glow = r.cloud(1, new Float32Array(5)); }
  step(dt) { this.t += dt; this.yaw += dt * .05; this.ph = this.t * 1.75; this.star.spin = this.ph; this.cam = { t: [0, 0, 0], y: this.yaw, p: .34 + .22 * Math.sin(this.t * .09), d: 11.5 - 2.8 * Math.sin(this.t * .06) }; const i = this.tilt; this.m = [Math.sin(i) * Math.cos(this.ph), Math.cos(i), -Math.sin(i) * Math.sin(this.ph)]; }
  detail() { return 'A neutron star the size of a city, slowed down so you can see it spin'; }
  draw(cam, time) {
    const r = this.r, L = this.L, m = this.m, u = V.unit(V.cross([0, 1, 0], m)), w = V.cross(m, u); r.full('sky', cam, { gain: .6 }); r.drawCloud(cam, r.stars, false, true); r.drawBody(cam, this.star, [0, 9, 0], time * 3);
    L.clear(); for (const [q, S] of [[12, 1.5], [12, 2.6], [12, 4.2]]) for (let k = 0; k < q; k++) { const p = (k + S) / q * TAU, c = Math.cos(p), s = Math.sin(p), a0 = Math.asin(Math.sqrt(.36 / S)); for (let j = 0; j <= 46; j++) { const th = mix(a0, Math.PI - a0, j / 46), R = S * Math.sin(th) ** 2, x = R * Math.sin(th), y = R * Math.cos(th); L.add(...[0, 1, 2].map(n => m[n] * y + (u[n] * c + w[n] * s) * x), .34, .5, 1, .3 / (.5 + R * .5)); } L.cut(); } // dipole field lines
    r.drawLines(cam, L, 1.3); r.full('pulsar', cam, { time: this.t, ph: this.ph, tilt: this.tilt });
    const v = V.unit(cam.eye), al = Math.acos(Math.min(1, Math.abs(V.dot(v, m)))), k = Math.exp(-al * al / .05); this.glow.look.set([1.7 + 3.4 * k, .62, .78, 1, .9 + 1.6 * k]); r.drawCloud(cam, this.glow, true); // brightens as a beam swings past us
  }
  dispose() { this.r.freeCloud(this.glow); }
}

/* ---------- scene: Voyager 1 ---------- */
const REC = 3 / 10 * TAU + TAU / 20; // which side of the body carries the Golden Record
function voyagerMesh() { // metres; +y points at Earth, where the big dish looks
  const g = new Build(), white = [.82, .82, .8, .25], grey = [.42, .43, .45, .5], dark = [.05, .05, .055, .3], gold = [1, .66, .2, 1], foil = [.5, .36, .17, .8], black = [.022, .022, .025, .45], y0 = .28, f = 1.24, dish = o => Array.from({ length: 22 }, (_, i) => { const r = .06 + i / 21 * 1.77; return [r, r * r / 4 / f + o]; });
  g.lathe(dish(0), y0, white, 72).lathe(dish(-.035), y0, [.6, .6, .6, .2], 72).lathe([[1.83, 1.83 ** 2 / 4 / f - .035], [1.86, .67], [1.83, 1.83 ** 2 / 4 / f]], y0, white, 72);
  for (let k = 0; k < 3; k++) { const a = k * TAU / 3 + .5; g.tube([Math.cos(a) * 1.05, y0 + .23, Math.sin(a) * 1.05], [Math.cos(a) * .16, y0 + 1.2, Math.sin(a) * .16], .016, .016, grey, 6); } g.tube([0, y0 + 1.14, 0], [0, y0 + 1.25, 0], .27, .22, white, 28).tube([0, y0, 0], [0, y0 + .3, 0], .13, .08, grey, 16);
  const bus = (y1, y2, r, c) => { for (let k = 0; k < 10; k++) { const a = k / 10 * TAU, b = (k + 1) / 10 * TAU, m = (a + b) / 2, n = [Math.cos(m), 0, Math.sin(m)], P = (t, y) => [Math.cos(t) * r, y, Math.sin(t) * r], q = [P(a, y1), P(b, y1), P(b, y2), P(a, y2)].map(p => g.vert(p, n, k % 3 ? c : foil)); g.i.push(q[0], q[1], q[2], q[0], q[2], q[3]); } };
  bus(-.58, -.1, .89, dark); g.tube([0, -.585, 0], [0, -.58, 0], .88, .88, black, 10).tube([0, -.1, 0], [0, -.095, 0], .88, .88, grey, 10).tube([0, -.85, 0], [0, -.58, 0], .3, .42, grey, 20);
  for (let k = 0; k < 10; k++) { const a = k / 10 * TAU, c = Math.cos(a), s = Math.sin(a); g.tube([c * .9, -.6, s * .9], [c * .9, -.08, s * .9], .02, .02, grey, 6); if (k % 2) g.tube([c * .86, -.1, s * .86], [c * .95, y0 + .16, s * .95], .014, .014, grey, 5); }
  { const m = REC, n = [Math.cos(m), 0, Math.sin(m)], o = V.add([0, -.34, 0], n, .855), q = d => V.add(o, n, d); g.tube(q(0), q(.03), .19, .19, gold, 48); for (const r of [.17, .12, .07]) g.tube(q(.03), q(.033), r, r - .012, [1, .74, .3, 1], 40); g.tube(q(.03), q(.045), .02, .02, grey, 10); } // the Golden Record
  const A = [.8, -.35, .15], E = [3.6, -.75, .3]; g.truss(A, E, .1, 9, grey); for (let k = 0; k < 3; k++) { const a = [2.05 + k * .6, -.62 - k * .085, .24 + k * .02], b = V.add(a, V.unit(V.sub(E, A)), .52); g.tube(a, b, .2, .2, [.09, .09, .1, .5], 18); for (let j = 0; j < 6; j++) { const t = j / 6 * TAU, o = [0, Math.cos(t) * .24, Math.sin(t) * .24]; g.tube(V.add(a, o), V.add(b, o), .035, .035, dark, 5); } } // power sources
  const S = [-.8, -.3, -.1], T = [-3, -.12, -.25]; g.truss(S, T, .12, 7, grey).box([-3.1, -.2, -.25], [.42, .5, .42], foil).box([-3.12, .16, -.25], [.3, .22, .5], dark).tube([-3.15, -.2, -.45], [-3.15, -.2, -1.15], .13, .13, white, 20).tube([-2.95, -.38, -.45], [-2.95, -.38, -.85], .08, .1, dark, 16).tube([-3.3, .05, 0], [-3.3, .05, .5], .16, .2, grey, 20).tube([-1.7, -.05, -.2], [-1.7, .2, -.2], .13, .13, white, 14).box([-2.2, .02, -.2], [.3, .22, .3], dark); // cameras and instruments
  g.truss([.35, -.55, .75], [2.4, -2.6, 12.2], .13, 44, [.62, .6, .55, .4]).tube([1.3, -1.52, 6.2], [1.3, -1.3, 6.2], .1, .1, white, 12).tube([2.4, -2.6, 12.2], [2.42, -2.65, 12.5], .12, .12, white, 12); // magnetometer boom
  g.tube([.2, -.6, -.8], [6.4, -4.2, -7.6], .02, .012, [.75, .75, .75, .3], 5).tube([-.2, -.6, -.8], [-6.9, -4.2, -7.1], .02, .012, [.75, .75, .75, .3], 5); return g;
}
class Voyager {
  constructor(r) {
    this.r = r; this.title = 'Voyager 1'; this.bloom = .12; this.duration = 80; this.t = 0; this.msaa = true; this.mesh = r.mesh(voyagerMesh(), 1); this.sun = V.unit([-.5, .46, -.73]);
    const s = this.sun, ax = V.unit(V.cross([0, 1, 0], s)); this.mesh.inst.set([0, 0, 0, 1, ...ax, Math.acos(s[1]), 1, 1, 1, 0]); const th = Math.acos(s[1]), turn = v => { const c = V.cross(ax, v), q = V.dot(ax, v) * (1 - Math.cos(th)); return [0, 1, 2].map(i => v[i] * Math.cos(th) + c[i] * Math.sin(th) + ax[i] * q); }, n0 = turn([Math.cos(REC), 0, Math.sin(REC)]);
    this.rec = V.add(turn([0, -.34, 0]), n0, .88); this.ry = Math.atan2(n0[0], n0[2]); this.rp = Math.asin(n0[1]); this.sy = Math.atan2(s[0], s[2]); this.dirn = wrap(this.ry - this.sy) < 0 ? -1 : 1;
    this.home = r.cloud(2, new Float32Array([46, 1, .93, .8, 2.6, 190, 1, .8, .55, .13])); this.home.pos.set(V.add([0, 0, 0], s, 2500)); this.home.pos.set(V.add([0, 0, 0], s, 2500), 3);
    const n = this.n = 700, look = new Float32Array(n * 5); this.dust = r.cloud(n, look); this.dp = Float32Array.from({ length: n * 3 }, () => rnd(-22, 22)); for (let i = 0; i < n; i++) look.set([rnd(.012, .03), .7, .8, 1, rnd(.08, .3)], i * 5);
  }
  step(dt) {
    this.t += dt; this.yaw += dt * .062; const s = this.sun, P = this.dust.pos, D = this.dp; // specks drift toward the Sun as the probe moves away from it
    for (let i = 0; i < D.length; i++) P[i] = ((D[i] + s[i % 3] * this.t * 1.1 + 22) % 44 + 44) % 44 - 22;
    // open on the Golden Record, pull back to the whole craft, swing round toward the sunlit side, then let it shrink away
    const u = ease(clamp((this.t - 5) / 17, 0, 1)), v = ease(clamp((this.t - 56) / 24, 0, 1)), y = this.sy + this.dirn * (2.25 - 1.75 * ease(clamp((this.t - 10) / 62, 0, 1)));
    this.cam = { t: this.rec.map((q, i) => mix(q, [.3, -.5, .8][i], u)), y: this.ry + .12 * Math.sin(this.t * .2) + wrap(y - this.ry) * u, p: mix(this.rp + .1, .12 + .16 * Math.sin(this.t * .06), u), d: Math.exp(mix(mix(Math.log(1.15), Math.log(11), u), Math.log(27), v)) };
  }
  detail() { const y = (Date.now() - Date.UTC(2027, 0, 1)) / 31557600e3, au = 172.8 + 3.57 * y; return 'Now about ' + au.toFixed(1) + ' AU from the Sun (' + (au * .1495979).toFixed(1) + ' billion km), moving at 17 km/s'; }
  draw(cam) { const r = this.r; r.full('sky', cam, { gain: .8 }); r.drawCloud(cam, r.stars, false, true); r.drawCloud(cam, this.home); r.drawMesh(cam, this.mesh, 1, { sun: this.sun, light: [1.22, 1.16, 1.06], fill: [.115, .12, .15], bump: 0, fog: [4e3, 5e3] }); r.drawCloud(cam, this.dust); }
  dispose() { this.r.freeMesh(this.mesh); this.r.freeCloud(this.home); this.r.freeCloud(this.dust); }
}

/* ---------- controller ---------- */
const SCENES = { solar: Solar, asteroids: Asteroids, threebody: ThreeBody, supernova: Supernova, pulsar: Pulsar, galaxies: Galaxies, voyager: Voyager, blackhole: BlackHole };
class SpaceSim {
  constructor(canvas, o = {}) {
    this.canvas = canvas; this.o = o; this.fps = o.fps === undefined ? 30 : o.fps; this.power = o.power || 'low-power'; this.list = (o.scenes || []).filter(n => SCENES[n]); if (!this.list.length) this.list = Object.keys(SCENES); this.cycle = o.cycle !== false; this.speed = o.speed || 1; this.paused = false; this.clock = 0; this.q = 1; this.slow = 0; this.fast = 0; this.user = { y: 0, p: 0, z: 1, idle: 99 }; this.label = '';
    this.r = new Renderer(canvas, this.power); this.load(SCENES[o.scene] ? o.scene : this.list[0]);
    this.frame = this.frame.bind(this); this.lost = e => { e.preventDefault(); this.dead = true; }; this.back = () => { this.r = new Renderer(canvas, this.power); this.dead = false; this.scene = null; this.load(this.name); };
    canvas.addEventListener('webglcontextlost', this.lost); canvas.addEventListener('webglcontextrestored', this.back);
  }
  load(name) { (this.qs = this.qs || {})[this.name] = this.q; this.q = this.qs[name] || 1; this.slow = this.fast = 0; // each scene keeps the resolution this machine can manage for it
    if (this.scene && !this.dead) this.scene.dispose(); this.name = name; this.scene = new SCENES[name](this.r); this.time = 0; this.fade = 0; this.want = null; this.scene.step(1e-4, 0); if (this.o.onScene) this.o.onScene(name); }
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
    this.r.begin(s.msaa); s.draw(cam, this.clock); this.r.end(ease(this.fade), this.clock, s.bloom);
    const l = s.title + '|' + s.detail(); if (l !== this.label) { this.label = l; if (this.o.onLabel) this.o.onLabel(...l.split('|')); }
  }
  destroy() { this.stop(); this.canvas.removeEventListener('webglcontextlost', this.lost); this.canvas.removeEventListener('webglcontextrestored', this.back); const e = this.r.gl.getExtension('WEBGL_lose_context'); if (e) e.loseContext(); }
}
SpaceSim.scenes = Object.keys(SCENES); SpaceSim._test = { SH, QUAD, lambert, propagate, planMission, helio, Rockets, PLANETS, orbit, ORBITS, startOrbit, advance };
root.SpaceSim = SpaceSim;
})(typeof window !== 'undefined' ? window : globalThis);
