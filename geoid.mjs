// GTX samples are big-endian float32 values, indexed south to north.
export function readGeoid(buffer){
  if(buffer.byteLength<40)throw Error('Incomplete geoid grid');
  const grid=new DataView(buffer);
  const south=grid.getFloat64(0),west=grid.getFloat64(8);
  const dy=grid.getFloat64(16),dx=grid.getFloat64(24);
  const rows=grid.getUint32(32),cols=grid.getUint32(36);
  if(south!==-90||west!==-180||dy!==0.25||dx!==0.25||
     rows!==721||cols!==1440||buffer.byteLength!==40+4*rows*cols){
    throw Error('Unexpected EGM96 grid');
  }
  const sample=(y,x)=>grid.getFloat32(40+4*(y*cols+x));
  const mix=(a,b,t)=>a+(b-a)*t;
  return (lat,lon)=>{
    if(!Number.isFinite(lat)||!Number.isFinite(lon)||lat<-90||lat>90)return NaN;
    const y=(lat-south)/dy,x=(((lon-west)%360)+360)%360/dx;
    const y0=Math.floor(y),y1=Math.min(y0+1,rows-1),x0=Math.floor(x),x1=(x0+1)%cols;
    return mix(mix(sample(y0,x0),sample(y0,x1),x-x0),
      mix(sample(y1,x0),sample(y1,x1),x-x0),y-y0);
  };
}
