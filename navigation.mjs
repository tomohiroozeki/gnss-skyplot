// Broadcast ephemeris propagation. State vectors are in km and seconds.
const GPS_MU=398600.5, OTHER_MU=398600.4418;
const EARTH_RATE=7.2921151467e-5, BDS_RATE=7.292115e-5;
const GLO_MU=398600.44,GLO_RATE=7.292115e-5,GLO_RADIUS=6378.136,GLO_J2=1.0826257e-3;
const GEO_TILT=-5*Math.PI/180;

function kepler(system,prn,v,t) {
  const [sow,sqrtA,e,m0,dn,arg,omega0,omegaDot,iDot,i0,crc,cuc,cus,crs,cic,cis]=v;
  const a=sqrtA**2, mu='EC'.includes(system)?OTHER_MU:GPS_MU;
  const w=system==='C'?BDS_RATE:EARTH_RATE;
  const mean=m0+(Math.sqrt(mu*1e9/(a**3))+dn)*t;
  let anomaly=mean;
  for(let iteration=0,previous=0;Math.abs(anomaly-previous)>1e-13;iteration++){
    previous=anomaly;
    anomaly-=(anomaly-e*Math.sin(anomaly)-mean)/(1-e*Math.cos(anomaly));
    if(iteration===29)return null;
  }
  const phase=Math.atan2(Math.sqrt(1-e*e)*Math.sin(anomaly),Math.cos(anomaly)-e)+arg;
  const sin=Math.sin(2*phase),cos=Math.cos(2*phase);
  const u=phase+cus*sin+cuc*cos;
  const radius=(a*(1-e*Math.cos(anomaly))+crs*sin+crc*cos)/1000;
  const inclination=i0+iDot*t+cis*sin+cic*cos;
  const x=radius*Math.cos(u),y=radius*Math.sin(u);
  const geo=system==='C'&&(prn<=5||prn>=59);
  const node=omega0+(omegaDot-(geo?0:w))*t-w*sow;
  const X=x*Math.cos(node)-y*Math.cos(inclination)*Math.sin(node);
  const Y=x*Math.sin(node)+y*Math.cos(inclination)*Math.cos(node);
  const Z=y*Math.sin(inclination);
  if(!geo)return {x:X,y:Y,z:Z};
  const roll=w*t, ct=Math.cos(GEO_TILT),st=Math.sin(GEO_TILT);
  return {
    x:X*Math.cos(roll)+(Y*ct+Z*st)*Math.sin(roll),
    y:-X*Math.sin(roll)+(Y*ct+Z*st)*Math.cos(roll),
    z:-Y*st+Z*ct
  };
}
function derivatives([x,y,z,vx,vy,vz],[ax,ay,az]){
  const r2=x*x+y*y+z*z,r3=r2*Math.sqrt(r2);
  const j=1.5*GLO_J2*GLO_MU*GLO_RADIUS**2/(r2*r3);
  const radial=-GLO_MU/r3-j*(1-5*z*z/r2);
  const xy=radial+GLO_RATE**2;
  return [vx,vy,vz,xy*x+2*GLO_RATE*vy+ax,xy*y-2*GLO_RATE*vx+ay,(radial-2*j)*z+az];
}
function glonass(v,t){
  let state=v.slice(0,6);
  const acc=v.slice(6);
  while(Math.abs(t)>1e-9){
    const h=Math.sign(t)*Math.min(60,Math.abs(t));
    const k1=derivatives(state,acc);
    const k2=derivatives(state.map((x,i)=>x+h*k1[i]/2),acc);
    const k3=derivatives(state.map((x,i)=>x+h*k2[i]/2),acc);
    const k4=derivatives(state.map((x,i)=>x+h*k3[i]),acc);
    state=state.map((x,i)=>x+h*(k1[i]+2*k2[i]+2*k3[i]+k4[i])/6);
    t-=h;
  }
  const [x,y,z]=state;
  return {x,y,z};
}
export function broadcastPosition(prn,record,ms){
  const [toe,fit]=record,t=(ms-toe)/1000;
  if(!Number.isFinite(t)||Math.abs(t)>fit)return null;
  return extrapolatePosition(prn,record,ms);
}

// Only the forecast timeline calls this directly, after selecting the latest orbit.
export function extrapolatePosition(prn,record,ms){
  const [toe,,,,v]=record,t=(ms-toe)/1000;
  if(!Number.isFinite(t))return null;
  if(prn[0]==='R')return glonass(v,t);
  if(prn[0]==='S'){
    const result=v.slice(0,3).map((p,i)=>p+v[i+3]*t+v[i+6]*t*t/2);
    return {x:result[0],y:result[1],z:result[2]};
  }
  return kepler(prn[0],Number(prn.slice(1)),v,t);
}
