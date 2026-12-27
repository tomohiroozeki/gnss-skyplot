import {broadcastPosition,extrapolatePosition} from './navigation.mjs';

export const systems = ['GPS','GLONASS','Galileo','BeiDou','QZSS','SBAS','NavIC'];
export const colors = ['#58aaff','#ff787e','#4ee6b1','#f8bf68','#b599ff','#53d3e4','#f790ce'];
const R = Math.PI / 180;
export const HOUR = 3600000;
const gpsOrigin = Date.UTC(1980,0,6);
const leaps = ['1981-07','1982-07','1983-07','1985-07','1988-01','1990-01','1991-01','1992-07','1993-07','1994-07','1996-01','1997-07','1999-01','2006-01','2009-01','2012-07','2015-07','2017-01'].map(d=>Date.parse(d+'-01T00:00:00Z'));
export function offset(ms, zone) {
  return zone === 'JST' ? 9 * HOUR : zone === 'GPST' ? leaps.filter(d=>ms>=d).length*1000 : 0;
}
export function gpsTime(ms) {
  const gps = (ms + offset(ms,'GPST') - gpsOrigin)/1000;
  return [Math.floor(gps/604800), ((gps%604800)+604800)%604800];
}
export function hourTicks(start,end,zone,width) {
  const slots=Math.max(2,Math.floor(width/(end-start>=24*HOUR?112:65)));
  const step=([1,2,3,6,12,24].find(n=>end-start<=n*HOUR*slots) ??
    24*Math.ceil((end-start)/(24*HOUR*slots)))*HOUR;
  const wallStart=start+offset(start,zone), wallEnd=end+offset(end,zone);
  const ticks=[];
  for(let wall=Math.ceil(wallStart/step)*step;wall<=wallEnd;wall+=step){
    const iso=new Date(wall).toISOString();
    const ms=fromWall(iso.slice(0,19),zone);
    if(ms>=start && ms<=end)ticks.push({ms,date:iso.slice(5,10),label:iso.slice(11,16)});
  }
  return ticks;
}
export function fromWall(wall, zone) {
  const encoded=Date.parse(wall+'Z');
  let utc=encoded-offset(encoded,zone);
  utc=encoded-offset(utc,zone);
  return utc+offset(utc,zone)===encoded ? utc : NaN;
}
export function observer(lat, lon, height) {
  const p=lat*R, l=lon*R, h=height/1000;
  const sin=Math.sin(p), cos=Math.cos(p), sl=Math.sin(l), cl=Math.cos(l);
  const e2=6.6943799901413165e-3, n=6378.137/Math.sqrt(1-e2*sin*sin);
  return {x:(n+h)*cos*cl,y:(n+h)*cos*sl,z:(n*(1-e2)+h)*sin,sin,cos,sl,cl};
}
export function look(o, target) {
  const x=target.x-o.x,y=target.y-o.y,z=target.z-o.z;
  const east=-o.sl*x+o.cl*y;
  const north=-o.sin*(o.cl*x+o.sl*y)+o.cos*z;
  const up=o.cos*(o.cl*x+o.sl*y)+o.sin*z;
  return {az:(Math.atan2(east,north)/R+360)%360, el:Math.atan2(up,Math.hypot(east,north))/R,
    range:Math.hypot(x,y,z)};
}
export function prepare(catalog) {
  if(catalog.format!=='rinex3-nav') throw Error('Unsupported broadcast catalog');
  return catalog.satellites.map(s=>({
    ...s, system:systems['GRECJSI'.indexOf(s.prn[0])],
    metadata:s.metadata.map(([start,end,meta])=>[start?Date.parse(start):-Infinity,end?Date.parse(end):Infinity,meta])
  }));
}
// b34 seleph/selgeph/selseph, including the 1 s margin where used.
export const toeLimit={G:7201,R:1800,E:14400,C:21601,J:7201,S:360,I:7201};
// Live visualization accepts GLONASS ephemerides up to one hour from toe.
export const liveToeLimit={...toeLimit,R:3600};
const maxPrn={G:32,R:27,E:36,C:63,J:10,S:58,I:14};
export function currentEphemerides(records,limits=liveToeLimit) {
  return records.map(s=>{
    const system=s.prn[0];
    const prn=Number(s.prn.slice(1));
    if(prn<(system==='S'?20:1) || prn>maxPrn[system])return {...s,records:[]};
    const selected=s.records.flatMap(([toe,fit,...rest],i)=>{
      if(system==='E' && !s.messages?.[i]?.some(m=>(m[0]&512)!==0))return [];
      return [[toe,limits[system],...rest]];
    });
    return {...s,records:selected};
  });
}
export function coverage(records) {
  let start=Infinity,end=-Infinity;
  for(const satellite of records){
    for(const [toe,fit] of satellite.records){
      start=Math.min(start,toe-fit*1000);
      end=Math.max(end,toe+fit*1000);
    }
  }
  return [start,end];
}
function nearest(rows,ms,galileo) {
  let lo=0,hi=rows.length;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(rows[mid][0]<ms)lo=mid+1;
    else hi=mid;
  }
  // b34 default Galileo I/NAV requires toe < time. Sorted equal-distance
  // candidates use the last one, matching the <= comparison in the C loop.
  let left=lo-1,right=galileo?rows.length:lo;
  while(left>=0||right<rows.length){
    const before=left>=0?ms-rows[left][0]:Infinity;
    const after=right<rows.length?rows[right][0]-ms:Infinity;
    const row=before<after?rows[left--]:rows[right++];
    if(Math.abs(row[0]-ms)<=row[1]*1000)return row;
  }
  return null;
}
export function positions(records,ms,o) {
  return project(records,ms,o,(rows,prn)=>nearest(rows,ms,prn[0]==='E'),broadcastPosition);
}

export function forecastPositions(records,ms,o) {
  return project(records,ms,o,rows=>rows.at(-1),extrapolatePosition);
}

function project(records,ms,o,select,propagate) {
  return records.flatMap(record=>{
    const row=select(record.records,record.prn);
    if(!row)return [];
    const target=propagate(record.prn,row,ms);
    if(!target)return [];
    const geometry=look(o,target);
    if(!Number.isFinite(geometry.el))return [];
    const meta=record.metadata.find(([start,end])=>start<=ms&&ms<end)?.[2]??{};
    const label=record.prn[0]==='S'?String(Number(record.prn.slice(1))+100):record.prn;
    return [{...geometry,system:record.system,prn:record.prn,label,meta,
      epoch:row[0],health:row[2],channel:row[3],signals:capabilities({system:record.system,prn:record.prn,meta})}];
  });
}
export function parseMask(contents) {
  const [header,...lines]=contents.trim().split(/\r?\n/);
  if (header.replace(/^\uFEFF/,'').trim()!=='azimuth_deg,elevation_mask_deg' || lines.length<2) throw Error('header');
  const seen=new Set();
  return lines.map((line,i)=>{
    const cols=line.split(',').map(x=>x.trim());
    const [az,el]=cols.map(Number);
    if(cols.length!==2||cols.some(x=>!x)||!Number.isFinite(az)||az<0||az>360||
       !Number.isFinite(el)||el<0||el>90||seen.has(az%360)) throw Error(String(i+2));
    seen.add(az%360);
    return [az%360,el];
  }).sort((a,b)=>a[0]-b[0]);
}
export function maskAt(az, points, fixed, blend=true) {
  if(!points?.length) return fixed;
  az=((az%360)+360)%360;
  const next=points.findIndex(p=>p[0]>az);
  const [lo,hi]=[points[(next<=0?points.length:next)-1],points[next<0?0:next]];
  const span=(hi[0]-lo[0]+360)%360;
  return blend ? lo[1]+(hi[1]-lo[1])*((az-lo[0]+360)%360)/span : lo[1];
}
export const signalInfo = {
  'GPS L1 C/A':1575.42,'GPS L2C':1227.60,'GPS L5':1176.45,
  'Galileo E1':1575.42,'Galileo E5a':1176.45,'Galileo E5b':1207.14,'Galileo E6':1278.75,
  'GLONASS L1OF':1602,'GLONASS L2OF':1246,
  'BeiDou B1I':1561.098,'BeiDou B2I':1207.14,'BeiDou B3I':1268.52,'BeiDou B1C':1575.42,'BeiDou B2a':1176.45,
  'QZSS L1':1575.42,'QZSS L2':1227.60,'QZSS L5':1176.45,'QZSS L6':1278.75,
  'NavIC L5':1176.45,'NavIC S':2492.028
};
export function capabilities(record) {
  const block=record.meta.block ?? '';
  if(record.system==='GPS'){
    const signals=['GPS L1 C/A'];
    if(/^GPS-(IIR-M|IIF|III)/.test(block)) signals.push('GPS L2C');
    if(/^GPS-(IIF|III)/.test(block)) signals.push('GPS L5');
    return signals;
  }
  if(record.system==='Galileo' && /^GAL-[12]/.test(block)) return ['Galileo E1','Galileo E5a','Galileo E5b','Galileo E6'];
  if(record.system==='GLONASS' && /^GLO-(M|K)/.test(block)) return ['GLONASS L1OF','GLONASS L2OF'];
  if(record.system==='BeiDou' && /^BDS-2/.test(block)) return ['BeiDou B1I','BeiDou B2I','BeiDou B3I'];
  if(record.system==='BeiDou' && /^BDS-3/.test(block)) return ['BeiDou B1I','BeiDou B3I','BeiDou B1C','BeiDou B2a'];
  if(record.system==='QZSS' && /^QZS-/.test(block)) return ['QZSS L1','QZSS L2','QZSS L5','QZSS L6'];
  if(record.system==='NavIC' && /^IRS-1/.test(block)) return ['NavIC L5','NavIC S'];
  return [];
}
export function dop(rows) {
  // ENU and one receiver clock per represented constellation.
  const clocks=[...new Set(rows.map(s=>s.system))];
  const n=3+clocks.length;
  if(rows.length<n) return {reason:'count'};
  const matrix=Array.from({length:n},(_,i)=>Array.from({length:n*2},(_,j)=>Number(j===i+n)));
  for(const s of rows){
    const a=s.az*R,e=s.el*R,c=Math.cos(e);
    const vector=[c*Math.sin(a),c*Math.cos(a),Math.sin(e),...clocks.map(system=>Number(system===s.system))];
    for(let i=0;i<n;i++) for(let j=0;j<n;j++) matrix[i][j]+=vector[i]*vector[j];
  }
  const tolerance=rows.length*1e-10;
  for(let i=0;i<n;i++){
    let pivot=i;
    for(let j=i+1;j<n;j++) if(Math.abs(matrix[j][i])>Math.abs(matrix[pivot][i])) pivot=j;
    if(Math.abs(matrix[pivot][i])<tolerance) return {reason:'rank'};
    [matrix[i],matrix[pivot]]=[matrix[pivot],matrix[i]];
    const scale=matrix[i][i];
    matrix[i]=matrix[i].map(v=>v/scale);
    for(let j=0;j<n;j++) if(j!==i){
      const factor=matrix[j][i];
      matrix[j]=matrix[j].map((v,k)=>v-factor*matrix[i][k]);
    }
  }
  const d=matrix.map((r,i)=>r[n+i]);
  if(d.some(v=>v<=0||!Number.isFinite(v))) return {reason:'rank'};
  const h=d[0]+d[1], p=h+d[2];
  const clockTrace=d.slice(3).reduce((sum,v)=>sum+v,0);
  return {GDOP:Math.sqrt(p+clockTrace),PDOP:Math.sqrt(p),HDOP:Math.sqrt(h),
    VDOP:Math.sqrt(d[2]),TDOP:Math.sqrt(clockTrace)};
}
