import {readGeoid} from './geoid.mjs';
import {assess,assessLive,classify,forecastHealth,knownAt,marks,validate} from './health.mjs';
import {systems,colors,HOUR,offset,gpsTime,fromWall,observer,prepare,coverage,positions,forecastPositions,parseMask,maskAt,
  currentEphemerides,toeLimit,hourTicks,signalInfo,dop} from './core.mjs';

const $=id=>document.getElementById(id);
const svgNS='http://www.w3.org/2000/svg';
const make=(name,attrs={},text)=> {
  const el=document.createElementNS(svgNS,name);
  for(const [k,v] of Object.entries(attrs)) el.setAttribute(k,v);
  if(text!==undefined) el.textContent=text;
  return el;
};
const html=(name,text)=>Object.assign(document.createElement(name),text===undefined?{}:{textContent:text});
const configuration=['zone','speed','fixed','blocked','healthCheck','maskMode','interpolate','logic','bandCount','band','period','seriesMetric','seriesStart','seriesEnd'];
const metrics=['GDOP','PDOP','HDOP','VDOP','TDOP'];
const bands={
  'L1/E1':[1575.42,1561.098,1602],L2:[1227.6,1246],'L5/E5a':[1176.45],
  E5b:[1207.14],'L6/E6':[1278.75,1268.52],S:[2492.028]
};
let stored={};
try {stored=JSON.parse(localStorage.getItem('gnss-skyplot')??'{}')??{};} catch {}
let lang=stored.lang==='en'?'en':'ja';
let points=Array.isArray(stored.points)?stored.points:null;
const enabled=new Set(stored.systems??systems);
const selected=new Set(stored.signals??[]);
const excludedPrns=new Set();
const sectorElevations=Array.from({length:72},(_,i)=>{
  const value=stored.sectorElevations?.[i];
  return Number.isFinite(value)&&value>=0&&value<=90?value:null;
});
let now=Date.now(), time=Math.floor(now/1000)*1000, min=0,max=0,catalog,records=[], timer, graphTimer;

let dataIssue='', geoidHeight, geoidFailed=false;
let live=true, loading=false, connection='loading', index=new Map();
let predictionRows=[],currentRows=[];
const cacheKey='skyplot-v2:'+new URL('./latest.json',import.meta.url).pathname;
const t=(ja,en)=>lang==='ja'?ja:en;
document.documentElement.dataset.theme=stored.theme==='light'?'light':'dark';
for(const id of configuration){
  if(stored.options?.[id]!==undefined){
    if($(id).type==='checkbox') $(id).checked=stored.options[id];
    else $(id).value=stored.options[id];
  }
}
function roundBaseElevation(){
  const input=$('fixed');
  if(input.validity.stepMismatch && !input.validity.rangeUnderflow && !input.validity.rangeOverflow){
    input.valueAsNumber=Math.round(input.valueAsNumber);
  }
}
roundBaseElevation();
function persist(){
  try {localStorage.setItem('gnss-skyplot',JSON.stringify({
    lang,theme:document.documentElement.dataset.theme,points,systems:[...enabled],
    signals:[...selected],sectorElevations,options:Object.fromEntries(configuration.map(id=>[id,$(id).type==='checkbox'?$(id).checked:$(id).value]))
  }));}catch {}
}
if(Object.hasOwn(stored,'locations')||Object.hasOwn(stored,'excludedPrns')||
  ['lat','lon','height'].some(id=>Object.hasOwn(stored.options??{},id)))persist();
function format(ms, full=true){
  const wall=new Date(ms+offset(ms,$('zone').value)).toISOString();
  return full?wall.slice(0,16).replace('T',' '):wall.slice(11,16);
}
function syncTime(){
  $('when').value=new Date(time+offset(time,$('zone').value)).toISOString().slice(0,19);
  $('slider').value=time;
  const [week,seconds]=gpsTime(time);
  $('week').textContent=t('GPS週 ','GPS week ')+week+' · '+Math.floor(seconds).toLocaleString(lang)+' s';
}
function note(message=''){
  $('notice').textContent=message;
  $('notice').hidden=!message;
}
const sectorDialog=$('sectorDialog');
const sectorInputs=sectorElevations.map((_,index)=>{
  const label=html('label'),input=html('input');
  label.append(html('span',`${index*5}°–${(index+1)*5}°`),input);
  input.type='number';input.min=0;input.max=90;input.step='any';
  input.inputMode='decimal';
  input.placeholder='—';
  $('sectorRows').append(label);
  return input;
});
function openSectorDialog(){
  sectorInputs.forEach((input,i)=>{input.value=sectorElevations[i]??'';});
  $('sectorRows').scrollTop=0;
  sectorDialog.showModal();
}
$('sectorOpen').addEventListener('click',openSectorDialog);
$('sectorForm').addEventListener('submit',event=>{
  event.preventDefault();
  sectorInputs.forEach((input,i)=>{sectorElevations[i]=input.value===''?null:input.valueAsNumber;});
  sectorDialog.close();
  persist();render();
});
function options() {
  const fields=['lat','lon','height','fixed'];
  if(!geoidHeight||fields.some(id=>!$(id).value||!$(id).validity.valid)) return null;
  const [lat,lon,height,fixed]=fields.map(id=>Number($(id).value));
  const geoid=geoidHeight(lat,lon),ellipsoidHeight=height+geoid;
  const mode=$('maskMode').value;
  const maskPoints=mode==='sectors'?sectorElevations.map((value,i)=>[i*5,value??fixed]):
    mode==='custom'?points:null;
  return {lat,lon,height,fixed,observer:observer(lat,lon,ellipsoidHeight),showBlocked:$('blocked').checked,
    points:maskPoints,blend:mode==='custom'&&$('interpolate').value==='linear',
    band:$('band').value,bandCount:Number($('bandCount').value),
    all:$('logic').value==='AND'};
}
function calculate(ms,opt,history=false,forecast=null) {
  const useCurrent=history?ms>=catalog.fetched:live;
  const archived=history && !useCurrent;
  const source=useCurrent?currentRows:archived?knownAt(records,ms):records;
  const sats=forecast?forecastPositions(forecast,ms,opt.observer):
    positions(source,ms,opt.observer);
  const above=sats.filter(s=>{
    if(!enabled.has(s.system)||excludedPrns.has(s.prn)||s.el<0) return false;
    const capabilities=s.signals;
    if (opt.band&&!capabilities.some(k=>bands[opt.band].includes(signalInfo[k]))) return false;
    if (new Set(capabilities.map(k=>signalInfo[k])).size<opt.bandCount) return false;
    if (!selected.size) return true;
    const matches=[...selected].map(k=>capabilities.includes(k));
    return opt.all?matches.every(Boolean):matches.some(Boolean);
  });
  const visible=above.filter(s=>s.el>=maskAt(s.az,opt.points,opt.fixed,opt.blend));
  const current=Date.now();
  for(const s of above){
    const entries=index.get(s.prn), entry=entries.get(s.epoch);
    s.messages=entry.messages;
    if(forecast){
      s.check={...entry.forecast};
    }else if(useCurrent){
      ({check:s.check,messages:s.messages}=assessLive(s.prn,entries,s.epoch,catalog,history?ms:current));
    }else{
      const messages=archived?s.messages.filter(m=>m[2]<=ms):s.messages;
      s.check=assess(s.prn,messages,s.epoch,entry.originalFit,
        archived?{fetched:0,expires:catalog.expires}:catalog,archived?ms:current,archived);
    }
    classify(s,selected,opt.all,opt.band,opt.bandCount,signalInfo,bands);
  }
  const confirmed=visible.filter(s=>s.confirmed);
  const usable=$('healthCheck').checked?confirmed.filter(s=>s.usable):visible;
  return {above,visible,confirmed,usable,d:dop(usable),hasData:sats.length>0};
}
const systemOutputs=new Map();
for(let i=0;i<systems.length;i++){
  const system=systems[i], row=html('div'), label=html('label'), box=html('input'), dot=html('i'), out=html('output');
  row.className='system-row'; box.type='checkbox'; box.checked=enabled.has(system);
  dot.className='dot'; dot.style.setProperty('--dot',colors[i]);
  box.addEventListener('change',()=>toggle(system));
  label.append(box,dot,html('span',system));
  row.append(label,out); $('systemRows').append(row);
  const legend=html('button'); legend.type='button';
  legend.append(dot.cloneNode(),html('span',system));
  legend.addEventListener('click',()=>toggle(system));
  $('legend').append(legend);
  systemOutputs.set(system,{out,box,legend});
}
function toggle(system){
  if(enabled.has(system)) enabled.delete(system);
  else enabled.add(system);
  persist();
  render();
}
const metricOutputs=new Map();
for(const metric of metrics){
  const cell=html('div'), value=html('strong','—');
  cell.className='metric'; cell.append(html('small',metric),value);
  $('metrics').append(cell); metricOutputs.set(metric,value);
}
const signalOutputs=new Map();
for(const signal of Object.keys(signalInfo)){
  const row=html('div'), label=html('label'), box=html('input'), out=html('output');
  row.className='signal-row'; box.type='checkbox'; box.checked=selected.has(signal);
  box.addEventListener('change',()=>{
    if(box.checked) selected.add(signal); else selected.delete(signal);
    persist(); render();
  });
  label.append(box,html('span',signal));row.append(label,out);$('signalRows').append(row);
  signalOutputs.set(signal,out);
}

function updatePrnList(){
  const query=$('prnSearch').value.trim().toLowerCase();
  const fragment=document.createDocumentFragment();
  for(const {prn,system} of records){
    const label=prn.startsWith('S')?`${prn} / ${Number(prn.slice(1))+100}`:prn;
    if(!`${label} ${system}`.toLowerCase().includes(query))continue;
    const row=html('label'),box=html('input');
    box.type='checkbox';box.checked=!excludedPrns.has(prn);
    box.addEventListener('change',()=>{
      if(box.checked)excludedPrns.delete(prn);
      else excludedPrns.add(prn);
      updatePrnCount();render();
    });
    row.append(box,html('span',`${label} · ${system}`));
    fragment.append(row);
  }
  if(!fragment.childElementCount) fragment.append(html('small',t('該当する衛星がありません','No matching satellites')));
  $('prnRows').replaceChildren(fragment);
  updatePrnCount();
}
function updatePrnCount(){
  const count=records.filter(({prn})=>!excludedPrns.has(prn)).length;
  $('prnCount').textContent=t(`${records.length}機中 ${count}機を選択`,`${count} of ${records.length} selected`);
}
$('prnSearch').addEventListener('input',updatePrnList);
$('prnAll').addEventListener('click',()=>{
  excludedPrns.clear();updatePrnList();render();
});
$('prnNone').addEventListener('click',()=>{
  for(const {prn} of records)excludedPrns.add(prn);
  updatePrnList();render();
});

const sky=$('sky'), cx=320,cy=291,radius=238;
const polar=(az,el)=> {
  const r=radius*(90-el)/90,a=az*Math.PI/180;
  return [cx+r*Math.sin(a),cy-r*Math.cos(a)];
};
const defs=make('defs'), pattern=make('pattern',{id:'hatch',width:6,height:6,patternUnits:'userSpaceOnUse',patternTransform:'rotate(40)'});
pattern.append(make('line',{x1:0,y1:0,x2:0,y2:6,stroke:'#c19386','stroke-opacity':.55,'stroke-width':1}));
defs.append(pattern);sky.append(defs);
const grid=make('g',{'aria-hidden':'true'});
const mask=make('path',{fill:'url(#hatch)','fill-rule':'evenodd','aria-hidden':'true'});
const maskBorder=make('path',{fill:'none',stroke:'#bc9687','stroke-width':1,'stroke-dasharray':'3 4','aria-hidden':'true'});
sky.append(mask,grid,maskBorder);
for(const elevation of [0,15,30,45,60,75]){
  const r=radius*(90-elevation)/90;
  grid.append(make('circle',{cx,cy,r,fill:'none',class:'axis'}));
  if(elevation) grid.append(make('text',{x:cx+8,y:cy-r+15,class:'grid-text'},elevation+'°'));
}
for(let az=0;az<360;az+=30){
  const [x,y]=polar(az,0),[lx,ly]=polar(az,-10);
  grid.append(make('line',{x1:cx,y1:cy,x2:x,y2:y,class:az%90===0?'axis':'axis light'}));
  const text=({0:'N',90:'E',180:'S',270:'W'})[az];
  grid.append(make('text',{x:lx,y:ly,'text-anchor':'middle','dominant-baseline':'middle',
    class:'compass '+(text?'cardinal':'')+(az===0?' north':'')},text??az+'°'));
}
grid.append(make('circle',{cx,cy,r:3,fill:'var(--accent)'}));
const markerLayer=make('g');
sky.append(markerLayer);
function drawPlot(result,opt){
  markerLayer.replaceChildren();
  const outline=Array.from({length:361},(_,az)=>az);
  if(opt?.points&&!opt.blend){
    for(const [az] of opt.points) outline.push(Math.max(0,az-0.0000001),az);
    outline.push(359.9999999);outline.sort((a,b)=>a-b);
  }
  const inner=opt?'M'+outline.map(az=>polar(az,maskAt(az,opt.points,opt.fixed,opt.blend)).join(',')).join('L')+'Z':'';
  mask.setAttribute('d',opt?`M${cx-radius},${cy}a${radius},${radius} 0 1 0 ${radius*2},0a${radius},${radius} 0 1 0 -${radius*2},0Z${inner}`:'');
  maskBorder.setAttribute('d',inner);
  if(!result?.hasData) return;
  const visible=new Set(result.visible);
  const examples=opt.showBlocked?result.above:result.visible;
  for(const s of [...examples].sort((a,b)=>Number(visible.has(a))-Number(visible.has(b)))){
    const [x,y]=polar(s.az,s.el), color=colors[systems.indexOf(s.system)];
    const mark=marks[s.check.status];
    const description=`${s.system} ${s.label} · ${s.check.status} · AZ ${s.az.toFixed(1)}° · EL ${s.el.toFixed(1)}°`;
    const g=make('g',{transform:`translate(${x} ${y})`,class:'mark',tabindex:0,role:'button','aria-label':description,
      'data-health':s.check.status,opacity:visible.has(s)?(s.confirmed?1:.42):.24});
    g.append(make('title',{},description),make('circle',{r:14,fill:'transparent'}),
      make('circle',{r:6.5,fill:color,stroke:'var(--inset)','stroke-width':1.4}),
      make('text',{x:x>505?-10:10,y:-7,'text-anchor':x>505?'end':'start'},s.label+(mark?' '+mark:'')));
    g.addEventListener('click',()=>detail(s));
    g.addEventListener('keydown',event=>{
      if(event.key==='Enter'||event.key===' '){event.preventDefault();detail(s);}
    });
    markerLayer.append(g);
  }
}
function detail(s){
  $('detailDialog').dataset.prn=s.prn;
  $('satTitle').textContent=s.system+' · '+s.label;
  const unknown=t('未確認','Unknown'), launched=s.meta.launched;
  const years=launched&&time>=Date.parse(launched)?((time-Date.parse(launched))/(HOUR*24*365.2425)).toFixed(1):null;
  const orbit=s.system==='SBAS'||/[23]G$/.test(s.meta.block??'')?'GEO':
    /BDS-.*I$|IRS-.*I$/.test(s.meta.block??'')?'IGSO':
    /^QZS-.*I$/.test(s.meta.block??'')?'QZO':
    ['GPS','Galileo','GLONASS'].includes(s.system)||/^BDS-.*M/.test(s.meta.block??'')?'MEO':null;
  const signalText=s.signals.map(k=>k+' · '+(k.startsWith('GLONASS')&&s.channel!==null?(signalInfo[k]+s.channel*(k.includes('L1')?0.5625:0.4375)).toFixed(4):signalInfo[k])+' MHz'+(k.startsWith('GLONASS')&&s.channel===null?t('（基準）',' (base)'):'')).join(' / ');
  const reason=s.check.status==='stale'?t('期限切れ','Expired'):
    s.check.status==='conflict'?t('情報が一致しません','Conflicting records'):
    !live?t('指定時刻の情報なし','No data for this time'):
    s.check.reason==='signal'?t('選択した信号は判定対象外','Selected signal not covered'):
    s.messages.length?t('この信号・衛星の判定は未対応','Unsupported signal or satellite'):t('未取得','Not received');
  const fields=[
    [t('システム','System'),s.system],[t('PRN / 識別子','PRN / identifier'),s.label],['SVN',s.meta.svn],
    ['NORAD ID',s.meta.norad],['Block',s.meta.block],[t('メーカー','Manufacturer'),null],
    [t('打ち上げ日','Launch date'),launched],[t('打ち上げ後の年数','Years since launch'),years],
    ['Health',s.confirmed?(s.usable?t('正常','Healthy'):t('異常','Unhealthy')):t('Health情報なし','No health information')+' · '+reason],
    [t('信号別・衛星別','Signal / SV'),Object.entries(s.check.fields).map(([k,v])=>k+' '+v).join(' / ')],
    [t('放送 Health (生値)','Broadcast health (raw)'),s.messages.map(([src,v])=>(src===517?'I/NAV ':src===258?'F/NAV ':'')+v).join(' / ')],
    [t('搭載信号','Signal capabilities'),signalText],
    [t('原子時計','Atomic clock'),null],[t('軌道種別','Orbit class'),orbit],
    [t('方位角','Azimuth'),s.az.toFixed(2)+'°'],[t('仰角','Elevation'),s.el.toFixed(2)+'°'],
    [t('距離','Range'),s.range.toFixed(1)+' km'],[t('軌道元期','Orbit epoch'),new Date(s.epoch).toISOString().slice(0,19)+' UTC'],
    [t('出典','Sources'),'BKG BCEP08BKG0 · RINEX 3.05 / IGS SINEX']
  ];
  const list=html('dl');
  for(const [label,value] of fields) list.append(html('dt',label),html('dd',String(value===null||value===undefined||value===''?unknown:value)));
  $('detail').replaceChildren(list);
  if(!$('detailDialog').open)$('detailDialog').showModal();
}

function graph(result,opt) {
  const plot=$('series'), width=Math.max(280,plot.clientWidth),height=170;
  plot.setAttribute('viewBox',`0 0 ${width} ${height}`);
  plot.replaceChildren();
  if(!opt||!catalog) return;
  const period=$('period').value,custom=period==='custom', zone=$('zone').value;
  const half=Number(period)*HOUR/2;
  const requestedStart=custom?fromWall($('seriesStart').value,zone):time-half;
  const requestedEnd=custom?fromWall($('seriesEnd').value,zone):time+half;
  const start=Math.max(min,requestedStart),end=requestedEnd,metric=$('seriesMetric').value;
  const now=Date.now();
  const checkHealth=$('healthCheck').checked;
  const forecastNote=$('forecastNote');
  forecastNote.hidden=!(start<end && end>now);
  forecastNote.textContent=checkHealth
    ?t('破線は最後に確認したHealthに基づく予測です。','Dashed lines are forecasts using last known health.')
    :t('破線はHealthによる除外なしの予測です。','Dashed lines are forecasts without Health filtering.');
  forecastNote.textContent+=' '+t('放送暦の長時間の外挿は、実際の利用可否や精度を保証しません。',
    'Long extrapolations of broadcast orbits do not guarantee availability or accuracy.');
  $('seriesNote').textContent=start<end?`${format(start)} – ${format(end)} ${$('zone').value}`:'—';
  if(!(start<end)){
    plot.append(make('text',{x:width/2,y:75,class:'grid-text','text-anchor':'middle'},t('計算範囲内の期間を指定してください','Choose a period within the coverage window')));
    return;
  }
  const count=72;
  const valueAt=(at,future)=>{
    const r=calculate(at,opt,true,future?(checkHealth?predictionRows:records):null);
    const hasValue=checkHealth?r.confirmed.length:r.hasData;
    return !hasValue?null:metric==='count'?r.usable.length:r.d[metric]??null;
  };
  const history=[],forecast=[];
  for(let i=0;i<=count;i++){
    const at=start+(end-start)*i/count;
    const future=at>now;
    (future?forecast:history).push([at,valueAt(at,future)]);
  }
  if(start<=now && now<end){
    const [lastTime,lastValue]=history.at(-1);
    const present=lastTime===now?lastValue:valueAt(now,false);
    const predicted=valueAt(now,true);
    if(lastTime!==now)history.push([now,present]);
    forecast.unshift([now,predicted]);
    // Join at the current value and show any model difference at that instant.
    if(present!==null && predicted!==null && present!==predicted)forecast.unshift([now,present]);
  }
  const values=[...history,...forecast].map(([,value])=>value).filter(value=>value!==null);
  const peak=Math.max(1,...values);
  const divisions=metric==='count'?Math.ceil(peak/10):4;
  const top=metric==='count'?divisions*10:peak*1.06;
  const x0=43, right=22,y0=15, bottom=40;
  const x=at=>x0+(at-start)/(end-start)*(width-x0-right),y=v=>height-bottom-v/top*(height-y0-bottom);
  if(end>now){
    const boundary=x(Math.max(start,now));
    plot.append(make('rect',{x:boundary,y:y0,width:x(end)-boundary,height:height-y0-bottom,
      fill:'var(--accent)',opacity:'.065'}));
  }
  for(let i=0;i<=divisions;i++){
    const v=i*top/divisions, yy=y(v);
    plot.append(make('line',{x1:x0,y1:yy,x2:x(end),y2:yy,class:'axis'}));
    plot.append(make('text',{x:x0-8,y:yy+4,class:'grid-text','text-anchor':'end'},Number(v.toFixed(1))));
  }
  let lastDate='';
  for(const {ms,date,label} of hourTicks(start,end,zone,width-x0-right)){
    const xx=x(ms);
    const attr={x:xx,class:'grid-text','text-anchor':'middle'};
    plot.append(make('text',{...attr,y:height-21,'data-hour':ms},label));
    if(date!==lastDate)plot.append(make('text',{...attr,y:height-6},date));
    lastDate=date;
  }
  const xx=x(time);
  if(time>=start&&time<=end)plot.append(make('line',{x1:xx,x2:xx,y1:y0,y2:y(0),class:'axis light','data-time':time}));
  for(const future of [false,true]){
    let pen=false;
    const path=(future?forecast:history).map(([at,v])=>{
      if(v===null){pen=false;return '';}
      const command=pen?'L':'M';
      pen=true;
      return command+x(at)+','+y(v);
    }).join(' ').trim();
    if(path)plot.append(make('path',{d:path,stroke:'var(--accent)','stroke-width':2,fill:'none',
      'data-series':future?'forecast':'history','stroke-dasharray':future?'6 4':'none'}));
  }
  if(!values.length) plot.append(make('text',{x:width/2,y:75,class:'grid-text','text-anchor':'middle'},t('計算可能な値がありません','No valid values')));
}
const help=$('svHelp'), hint=$('svHint');
function showHint(open){
  hint.hidden=!open;
  help.setAttribute('aria-expanded',String(open));
}
help.addEventListener('click',()=>showHint(hint.hidden));
document.addEventListener('click',e=>{
  if(!hint.hidden && !help.parentElement.contains(e.target))showHint(false);
});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape' && !hint.hidden){showHint(false);help.focus();}
});
help.addEventListener('blur',()=>showHint(false));
function localize(){
  help.setAttribute('aria-label',t('可視衛星数の集計条件','How visible satellites are counted'));
  document.documentElement.lang=lang;
  for(const el of document.querySelectorAll('[data-ja]')) el.textContent=el.dataset[lang];
  $('language').textContent=t('EN','日本語');
  updatePrnList();
  if(points) $('csvStatus').textContent=t(`${points.length} 点を適用`,`${points.length} points loaded`);
  render();
}
function render(rechart=true){
  const opt=options(), inRange=catalog&&time>=min&&time<=max;
  const result=opt&&inRange?calculate(time,opt):null;
  const plotMessage=!geoidHeight?(geoidFailed?
    t('標高の変換データを読み込めませんでした','Could not load altitude conversion data'):
    t('標高の変換データを読み込み中','Loading altitude conversion data')):!catalog?(dataIssue||t('軌道データを読み込み中','Loading orbital data')):
    !opt?t('座標と仰角マスクの入力値を確認してください','Check the coordinates and elevation mask'):
    !result?.hasData?t('指定日時の軌道データがありません','No orbital data for the selected time'):'';
  $('plotMessage').hidden=!plotMessage;
  $('plotMessage').textContent=plotMessage;
  const current=Date.now();
  const stale=catalog&&current>=catalog.expires;
  $('age').textContent=catalog?t('エフェメリス最終取得時刻 ','Ephemeris last acquired ')+format(catalog.fetched)+' '+$('zone').value:'';
  note(stale?t('情報が古くなっています。','Data is out of date.'):
    connection==='error'||connection==='offline'?
      (catalog?t('更新できないため、前回の情報を表示しています。','Showing previously saved data.'):
        t('衛星情報を取得できませんでした。','Satellite data is unavailable.')):'');
  if(catalog){
    $('range').textContent=t('計算範囲 ','Coverage ')+`${format(min)} – ${format(max)} ${$('zone').value}`;
  }
  $('observerCaption').textContent=opt?`${opt.lat.toFixed(4)}°, ${opt.lon.toFixed(4)}° · WGS84 · ${t('標高','Altitude')} ${opt.height} m`:'WGS84';
  $('seriesRange').hidden=$('period').value!=='custom';
  $('sectorOpen').hidden=$('maskMode').value!=='sectors';
  $('csvOptions').hidden=$('maskMode').value!=='custom';
  $('fixed').disabled=$('maskMode').value==='custom'&&!!points;
  const checkHealth=$('healthCheck').checked;
  $('healthOff').hidden=checkHealth;
  hint.textContent=checkHealth
    ?t('Health情報が確認でき、健全と判定された衛星のみ集計します。','Only satellites with verified, healthy status are counted.')
    :t('位置を計算でき、マスクとフィルターの条件を満たす衛星を集計します。','Satellites with calculated positions that pass the mask and filters are counted.');
  $('count').textContent=result?.hasData?String(result.usable.length):'—';
  for(const system of systems){
    const {out,box,legend}=systemOutputs.get(system);
    box.checked=enabled.has(system);legend.setAttribute('aria-pressed',box.checked);
    out.textContent=result?.hasData?String(result.usable.filter(s=>s.system===system).length):'—';
  }
  for(const [signal,out] of signalOutputs) out.textContent=result?.hasData?String(result.usable.filter(s=>s.signals.includes(signal) &&
    (!checkHealth || s.check.fields[signal]==='healthy')).length):'—';
  for(const [metric,out] of metricOutputs) out.textContent=result?.d[metric]?.toFixed(2)??'—';
  const d=result?.d;
  if($('detailDialog').open){
    const target=result?.above.find(s=>s.prn===$('detailDialog').dataset.prn);
    if(target)detail(target);
    else $('detailDialog').close();
  }
  $('dopNote').textContent=!result?.hasData?'':d.reason==='count'?t('観測数が未知数を下回っています。','Fewer observations than unknowns.'):
    d.reason==='rank'?t('衛星配置の行列が特異またはランク不足です。','Satellite geometry is singular or rank-deficient.'):
    '';
  drawPlot(result,opt);
  if(rechart){
    clearTimeout(graphTimer);
    graphTimer=setTimeout(()=>graph(result,opt),90);
  }
}
function changeTime(ms,rechart=true){
  if(!Number.isFinite(ms)){note(t('日時を確認してください。','Check the date and time.'));return;}
  time=Math.round(ms/1000)*1000;syncTime();render(rechart);
}
function stop(){
  clearInterval(timer);timer=null;
  $('play').dataset.ja='再生';$('play').dataset.en='Play';$('play').textContent=t('再生','Play');
}
let displayZone=$('zone').value;
$('zone').addEventListener('change',()=>{
  for(const id of ['seriesStart','seriesEnd']){
    const at=fromWall($(id).value,displayZone);
    if(Number.isFinite(at)) $(id).value=new Date(at+offset(at,$('zone').value)).toISOString().slice(0,16);
  }
  displayZone=$('zone').value;
  syncTime();
});
$('when').addEventListener('change',()=>{live=false;stop();changeTime(fromWall($('when').value,$('zone').value));});
$('now').addEventListener('click',()=>{live=true;stop();changeTime(Date.now());});
$('slider').addEventListener('input',()=>{live=false;stop();changeTime(Number($('slider').value));});
$('play').addEventListener('click',()=>{
  if(timer){stop();render();return;}
  live=false;
  if(!catalog)return;
  if(time<min||time>=max)changeTime(min);
  $('play').dataset.ja='一時停止';$('play').dataset.en='Pause';$('play').textContent=t('一時停止','Pause');
  let last=performance.now(), lastChart=last;
  timer=setInterval(()=>{
    const current=performance.now(),next=time+(current-last)*Number($('speed').value);
    const rechart=current-lastChart>1200||next>=max;
    if(rechart) lastChart=current;
    last=current;
    changeTime(Math.min(next,max),rechart);
    if(next>=max)stop();
  },220);
});
$('fixed').addEventListener('change',roundBaseElevation);
for(const id of configuration) $(id).addEventListener('change',()=>{persist();render();});
$('maskMode').addEventListener('change',()=>{
  if($('maskMode').value==='sectors')openSectorDialog();
});
for(const id of ['lat','lon','height','fixed']) $(id).addEventListener('input',()=>render());
$('language').addEventListener('click',()=>{lang=lang==='ja'?'en':'ja';persist();localize();});
$('theme').addEventListener('click',()=>{
  document.documentElement.dataset.theme=document.documentElement.dataset.theme==='dark'?'light':'dark';persist();
});
$('csv').addEventListener('change',async ()=>{
  const file=$('csv').files[0];if(!file)return;
  try {
    if(file.size>2_000_000) throw Error('size');
    points=parseMask(await file.text());persist();
    $('csvStatus').textContent=t(`${points.length} 点を適用`,`${points.length} points loaded`);
    render();
  }catch(error){
    const reason=error.message;
    $('csvStatus').textContent=reason==='header'?t('ヘッダーと2点以上の設定を確認してください。','Check the header and include at least two points.'):
      reason==='size'?t('ファイルの上限は2 MBです。','File exceeds 2 MB.'):
      t(`${reason}行目に無効な値または重複があります。`,`Invalid or duplicate value on line ${reason}.`);
  }finally{$('csv').value='';}
});
$('csvClear').addEventListener('click',()=>{points=null;$('csvStatus').textContent='';persist();render();});
function setLocation(lat,lon,height) {
  $('lat').value=lat.toFixed(6);$('lon').value=lon.toFixed(6);$('height').value=height.toFixed(2);
  render();
}
$('geo').addEventListener('click',()=>{
  if(!navigator.geolocation){note(t('このブラウザでは位置を取得できません。','Geolocation is unavailable.'));return;}
  navigator.geolocation.getCurrentPosition(({coords})=>{
    const {latitude,longitude,altitude}=coords;
    if(Number.isFinite(altitude))setLocation(latitude,longitude,altitude-geoidHeight(latitude,longitude));
    else {
      setLocation(latitude,longitude,Number($('height').value)||0);
      note(t('現在地の標高を取得できなかったため、入力中の標高を使用します。','Location altitude was unavailable. Using the entered altitude.'));
    }
  },()=>note(t('現在地を取得できませんでした。','Unable to get your location.')),{timeout:10000});
});
for(const close of document.querySelectorAll('.close'))close.addEventListener('click',()=>close.closest('dialog').close());
const map=$('map'), mapDialog=$('mapDialog');
const landLayer=make('g'), tileLayer=make('g'), pin=make('circle',{fill:'var(--accent)',stroke:'var(--text)','vector-effect':'non-scaling-stroke'});
map.append(landLayer,tileLayer,pin);
let loadMap, mapView, mapPoint, drag, tileFrame;
const tiles=new Map();
const clamp=(value,min,max)=>Math.max(min,Math.min(max,value));
const mapWidth=720;
function project([lon,lat]){
  const phi=clamp(lat,-85.05112878,85.05112878)*Math.PI/180;
  return [mapWidth*(lon+180)/360,mapWidth*(1-Math.asinh(Math.tan(phi))/Math.PI)/2];
}
function unproject({x,y}){
  return [y<=0?85.05112878:y>=mapWidth?-85.05112878:
    Math.atan(Math.sinh(Math.PI*(1-2*y/mapWidth)))*180/Math.PI,x/mapWidth*360-180];
}
function constrainView(value,span){
  return span>=mapWidth?(mapWidth-span)/2:clamp(value,0,mapWidth-span);
}
function setMapView(x,y,width){
  const w=clamp(width,0.045,1440),h=w/2;
  mapView={x:constrainView(x,w),y:constrainView(y,h),w,h};
  map.setAttribute('viewBox',`${mapView.x} ${mapView.y} ${w} ${h}`);
  pin.setAttribute('r',w/120);
  if($('mapLayer').value==='gsi'&&!tileFrame)tileFrame=requestAnimationFrame(drawTiles);
}
function selectMapPoint(x,y){
  mapPoint={x:clamp(x,0,mapWidth),y:clamp(y,0,mapWidth)};
  pin.setAttribute('cx',mapPoint.x);
  pin.setAttribute('cy',mapPoint.y);
  const [lat,lon]=unproject(mapPoint);
  $('mapCoords').textContent=`${lat.toFixed(5)}°, ${lon.toFixed(5)}°`;
}
function centerMap(lat,lon,width){
  const [x,y]=project([lon,lat]);
  selectMapPoint(x,y);
  setMapView(x-width/2,y-width/4,width);
}
function drawTiles(){
  tileFrame=null;
  if($('mapLayer').value!=='gsi')return;
  const {x,y,w,h}=mapView;
  const zoom=clamp(Math.round(Math.log2(mapWidth*map.clientWidth/(256*w))),2,17);
  const count=2**zoom,size=mapWidth/count;
  const wanted=new Set();
  for(let row=Math.max(0,Math.floor(y/size));row<Math.min(count,Math.ceil((y+h)/size));row++){
    for(let col=Math.max(0,Math.floor(x/size));col<Math.min(count,Math.ceil((x+w)/size));col++){
      const key=`${zoom}/${col}/${row}`;
      wanted.add(key);
      if(tiles.has(key))continue;
      const image=make('image',{x:col*size,y:row*size,width:size,height:size,
        referrerpolicy:'no-referrer',href:`https://cyberjapandata.gsi.go.jp/xyz/std/${key}.png`});
      tileLayer.append(image);
      tiles.set(key,image);
    }
  }
  for(const [key,image] of tiles){
    if(!wanted.has(key)){image.remove();tiles.delete(key);}
  }
}
$('mapLayer').addEventListener('change',()=>{
  const gsi=$('mapLayer').value==='gsi';
  $('gsiNote').hidden=!gsi;
  if(gsi)drawTiles();
  else {tileLayer.replaceChildren();tiles.clear();}
});
new ResizeObserver(()=>{if(mapDialog.open&&$('mapLayer').value==='gsi')drawTiles();}).observe(map);
mapDialog.addEventListener('close',()=>{
  $('mapLayer').value='world';
  $('mapLayer').dispatchEvent(new Event('change'));
});
function mapCoordinates(clientX,clientY){
  return new DOMPoint(clientX,clientY).matrixTransform(map.getScreenCTM().inverse());
}
function zoomMap(factor,anchor){
  const {x,y,w}=mapView;
  const width=clamp(w*factor,0.045,1440),ratio=width/w;
  setMapView(anchor.x-(anchor.x-x)*ratio,anchor.y-(anchor.y-y)*ratio,width);
}
$('mapOpen').addEventListener('click',async ()=>{
  mapDialog.showModal();
  $('mapCity').value='';
  centerMap(clamp(Number($('lat').value),-90,90),clamp(Number($('lon').value),-180,180),90);
  $('mapStatus').textContent='';
  if(!loadMap){
    loadMap=(async ()=>{
      const response=await fetch('./land.json');
      if(!response.ok)throw Error(response.status);
      const data=await response.json();
      const paths=data.features.flatMap(({geometry})=>
        (geometry.type==='Polygon'?[geometry.coordinates]:geometry.coordinates).map(rings=>
          make('path',{class:'land','fill-rule':'evenodd',
            d:rings.map(ring=>'M'+ring.map(p=>project(p).join(',')).join('L')+'Z').join('')})));
      landLayer.replaceChildren(...paths);
    })();
  }
  try{await loadMap;}catch{
    loadMap=null;
    $('mapStatus').textContent=t('地図を読み込めませんでした。','Could not load map.');
  }
});
for(const [id,factor] of [['mapIn',0.5],['mapOut',2]]) $(id).addEventListener('click',()=>{
  zoomMap(factor,{x:mapView.x+mapView.w/2,y:mapView.y+mapView.h/2});
});
$('mapWorld').addEventListener('click',()=>setMapView(-360,0,1440));
$('mapCity').addEventListener('change',()=>{
  if(!$('mapCity').value)return;
  centerMap(...$('mapCity').value.split(',').map(Number),22.5);
});
map.addEventListener('wheel',event=>{
  event.preventDefault();
  zoomMap(event.deltaY>0?1.25:0.8,mapCoordinates(event.clientX,event.clientY));
},{passive:false});
map.addEventListener('pointerdown',event=>{
  if(event.button!==0||drag)return;
  const bounds=map.getBoundingClientRect();
  drag={id:event.pointerId,x:event.clientX,y:event.clientY,view:mapView,moved:false,
    scale:Math.max(mapView.w/bounds.width,mapView.h/bounds.height)};
  map.setPointerCapture(event.pointerId);
});
map.addEventListener('pointermove',event=>{
  if(drag?.id!==event.pointerId)return;
  const dx=event.clientX-drag.x,dy=event.clientY-drag.y;
  if(Math.hypot(dx,dy)>5)drag.moved=true;
  if(drag.moved)setMapView(drag.view.x-dx*drag.scale,drag.view.y-dy*drag.scale,drag.view.w);
});
map.addEventListener('pointerup',event=>{
  if(drag?.id!==event.pointerId)return;
  if(!drag.moved){
    const {x,y}=mapCoordinates(event.clientX,event.clientY);
    if(x>=0&&x<=mapWidth&&y>=0&&y<=mapWidth)selectMapPoint(x,y);
  }
  drag=null;
});
map.addEventListener('lostpointercapture',()=>{drag=null;});
$('mapApply').addEventListener('click',()=>{
  setLocation(...unproject(mapPoint),Number($('height').value)||0);
  mapDialog.close();
});
new ResizeObserver(()=>{if(catalog)graph(null,options());}).observe($('series'));
syncTime();localize();
const geoidReady=fetch('./egm96_15.gtx').then(async response=>{
  if(!response.ok)throw Error(response.status);
  geoidHeight=readGeoid(await response.arrayBuffer());
  $('geo').disabled=false;
}).catch(error=>{
  geoidFailed=true;
  console.error(error);
}).finally(()=>render());

function install(data,metadata){
  validate(data,catalog);
  const rows=prepare({...data,satellites:data.satellites.map(s=>({...s,metadata:metadata[s.prn]??[]}))});
  const current=currentEphemerides(rows);
  const bounds=coverage(rows);
  bounds[1]=coverage(current)[1];
  if(!bounds.every(Number.isFinite)) throw Error('Invalid coverage');
  index=new Map(rows.map(s=>[s.prn,new Map(s.records.map(([epoch,originalFit],i)=>
    [epoch,{originalFit,fit:s.prn[0]==='E'?toeLimit.E:s.prn[0]==='C'?toeLimit.C-1:originalFit,
      messages:s.messages[i]}]))]));
  predictionRows=rows.filter(s=>{
    const check=forecastHealth(s);
    index.get(s.prn).get(s.records.at(-1)[0]).forecast=check;
    return check.status==='healthy';
  });
  catalog=data;
  records=rows;
  currentRows=current;
  [min,max]=bounds;
  $('slider').min=min;$('slider').max=max;
  updatePrnList();
  if(live) time=Math.floor(Date.now()/1000)*1000;
  syncTime();
}

const metadata=await fetch('./metadata.json').then(r=>r.ok?r.json():{}).catch(()=>({}));
try {
  const saved=localStorage.getItem(cacheKey);
  if(saved) install(JSON.parse(saved),metadata);
} catch {}
async function refresh(){
  if(loading)return;
  loading=true;
  try {
    const response=await fetch('./latest.json',{cache:'no-store',credentials:'omit',
      redirect:'error',signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw Error('HTTP');
    const data=await response.json();
    install(data,metadata);
    try {localStorage.setItem(cacheKey,JSON.stringify(data));} catch {}
    connection='ok';
    dataIssue='';
  }catch{
    connection=navigator.onLine?'error':'offline';
    dataIssue=t('衛星情報がありません','No satellite data');
  }finally{
    loading=false;
    render();
  }
}
window.addEventListener('offline',()=>{connection='offline';render(false);});
window.addEventListener('online',refresh);
function tick(){
  if(!catalog || timer)return;
  if(live)changeTime(Date.now(),false);
  else render(false);
}
setInterval(tick,15000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)tick();});
setInterval(()=>{if(!document.hidden && navigator.onLine)refresh();},15*60000);
await Promise.all([geoidReady,refresh()]);
