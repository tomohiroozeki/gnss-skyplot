const hour = 3600000;
export const marks = {healthy:'', unhealthy:'!', unknown:'?', stale:'◷', conflict:'≠'};

export function validate(data, previous, now=Date.now()) {
  const {generation, fetched, expires, satellites} = data;
  if (data.schema!==2 || data.source!=='BCEP08BKG0' || data.format!=='rinex3-nav' ||
      ![generation,fetched,expires].every(Number.isSafeInteger) ||
      generation<=0 || fetched<generation || fetched-generation>hour || fetched>now+60000 ||
      ![6*hour,12*hour].includes(expires-generation) || Date.parse(data.updated)!==generation ||
      !Array.isArray(satellites) || satellites.length<60 || satellites.length>500)
    throw Error('Invalid NAV snapshot');
  if (previous && (generation<previous.generation ||
      (generation===previous.generation && JSON.stringify(data)!==JSON.stringify(previous)) ||
      satellites.length<previous.satellites.length*0.75)) throw Error('Generation mismatch');

  const ids=new Set();
  for (const {prn,records,messages} of satellites) {
    if (!/^[GRECJSI]\d\d$/.test(prn) || ids.has(prn) || !Array.isArray(records) ||
        !records.length || !Array.isArray(messages) || records.length!==messages.length) throw Error('Invalid PRN');
    ids.add(prn);
    for (const [i,[epoch,fit,raw,channel,params]] of records.entries()) {
      if (!Number.isSafeInteger(epoch) || Math.abs(epoch-generation)>32*hour ||
          (i && epoch<=records[i-1][0]) || !(fit>0 && fit<=7200) ||
          !(channel===null || Number.isInteger(channel)) ||
          params.length!==('RS'.includes(prn[0])?9:16) || !params.every(Number.isFinite) ||
          !messages[i].length || raw!==messages[i][0][1] ||
          !messages[i].every(m=>Array.isArray(m) && m.length===(prn[0]==='R'?7:4) &&
            m.every(x=>x===null || Number.isFinite(x)) && Number.isInteger(m[1]) &&
            m[1]>=0 && m[1]<512 && Number.isSafeInteger(m[2]))) throw Error('Invalid orbit');
    }
  }
  return data;
}

export function assess(prn, messages, epoch, fit, snapshot, now, live) {
  const stale=now>=Math.min(snapshot.expires, epoch+fit*1000);
  const attention=!live || now<snapshot.fetched?'unknown':stale?'stale':null;
  if (attention || !messages?.length) return {status:attention||'unknown',fields:{}};
  return decodeHealth(prn,messages,toc=>now>=toc+fit*1000);
}

// Forecasts carry forward the last explicit indication for each message family.
// Records are ordered by reference epoch. Keep duplicates at that epoch to detect conflicts.
export function forecastHealth(record) {
  const latest=new Map();
  for(const group of record.messages){
    const seen=new Set();
    for(const message of group){
      const source=message[0];
      if(!seen.has(source))latest.set(source,[]);
      latest.get(source).push(message);
      seen.add(source);
    }
  }
  return decodeHealth(record.prn,[...latest.values()].flat(),()=>false);
}

function decodeHealth(prn,messages,expired) {
  const system=prn[0], fields={};
  const add=(name,state)=>{
    fields[name]=name in fields && fields[name]!==state?'conflict':state;
  };
  const seen=new Map();
  for (const [source, raw, toc,,,gloStatus,gloHealth] of messages) {
    if (seen.has(source) && seen.get(source)!==raw) return {status:'conflict',fields:{}};
    seen.set(source,raw);
    const flag=bad=>expired(toc)?'stale':bad?'unhealthy':'healthy';
    if (system==='E') {
      // RINEX source bits identify the signal group carrying the Health flags.
      if(source&5){
        add('Galileo E1',flag(raw&7));
        add('Galileo E5b',flag((raw>>6)&7));
      }
      if(source&2)add('Galileo E5a',flag((raw>>3)&7));
    } else if (system==='R' && raw<=1) {
      // Bn MSB is present in legacy records. In 3.05/4.01, use C only
      // when AC is set, and l(3) only when M identifies GLO-M/K.
      const extra=Number.isInteger(gloHealth) && gloHealth>=0 && gloHealth<=7;
      const badAlmanac=extra && (gloHealth&3)===2;
      const badString=extra && Number.isInteger(gloStatus) && ((gloStatus>>7)&3)===1 && (gloHealth&4);
      const state=flag(raw===1 || badAlmanac || badString);
      add('GLONASS L1OF',state);
      add('GLONASS L2OF',state);
    } else if (system==='S' && raw<64) {
      // RINEX 3.05 §5.4.4: URA index 15 rules out use even if MT17 is absent.
      add('SV',(raw&32)?flag(true):(raw&24)?'unknown':flag(raw&7));
    } else if (system==='J' && raw<64) {
      add('QZSS L1', (raw&17)===0 || (raw&17)===17 ? 'unknown' : flag(raw&34));
      add('QZSS L5',flag(raw&4));
    } else if (system==='G' && raw<64) {
      add('GPS L1 C/A', raw===0 || (raw&32) ? flag(raw&32) : 'unknown');
    } else if (system==='C' && raw<=1) {
      add('SV',flag(raw));
    }
  }
  const values=Object.values(fields);
  const status=['conflict','unhealthy','stale','unknown','healthy'].find(s=>values.includes(s)) || 'unknown';
  return {status,fields};
}

// Live orbits use the nearest reference time, which can be older than the latest broadcast
// (GPS/QZSS toe is ahead of transmission). A newer bad status must therefore override it.
// Only downgrades are applied: a newer healthy message never upgrades the selected orbit.
export function assessLive(prn, entries, epoch, snapshot, now) {
  const {fit,messages}=entries.get(epoch);
  const base=assess(prn,messages,epoch,fit,snapshot,now,true);

  const newest=new Map();
  for (const [later,entry] of entries) {
    if (later<=epoch) continue;
    for (const message of entry.messages) {
      const known=newest.get(message[0]);
      if (known?.later===later) known.messages.push(message);
      else if (!known || known.later<later) newest.set(message[0],{later,fit:entry.fit,messages:[message]});
    }
  }

  const check={status:base.status,fields:{...base.fields}}, shown=[...messages];
  for (const {later,fit:laterFit,messages:rows} of newest.values()) {
    const next=assess(prn,rows,later,laterFit,snapshot,now,true);
    if (!['conflict','unhealthy'].includes(next.status)) continue;

    if (check.status!=='conflict') check.status=next.status;
    for (const [name,state] of Object.entries(next.fields)) if (state==='unhealthy') check.fields[name]=state;
    shown.push(...rows);
  }
  if (check.status==='conflict') check.fields={};
  return {check,messages:shown};
}

// Past views may only use ephemerides whose reference time had already been reached.
export function knownAt(records, ms) {
  return records.map(s=>({...s,records:s.records.filter(([epoch])=>epoch<=ms)}));
}

export function eligible(s, selected, all, band, count, frequencies, bands) {
  const {status,fields}=s.check;
  if (status!=='healthy') return false;
  const ok=s.signals.filter(k=>fields[k]==='healthy');
  if (band && !ok.some(k=>bands[band].includes(frequencies[k]))) return false;
  if (new Set(ok.map(k=>frequencies[k])).size<count) return false;
  if (!selected.size) return status==='healthy';
  return all?[...selected].every(k=>ok.includes(k)):[...selected].some(k=>ok.includes(k));
}

export function classify(s,selected,all,band,count,frequencies,bands) {
  const {status}=s.check;
  if(status==='healthy' && !eligible(s,selected,all,band,count,frequencies,bands)){
    s.check.status='unknown';
    s.check.reason='signal';
  }
  s.confirmed=['healthy','unhealthy'].includes(s.check.status);
  s.usable=s.check.status==='healthy';
}
