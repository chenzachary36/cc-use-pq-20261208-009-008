export function element(tag,text='',attrs={}) {
  const node = document.createElement(tag);
  node.textContent = text;
  for (const [name,value] of Object.entries(attrs)) {
    if (value !== undefined) node.setAttribute(name,String(value));
  }
  return node;
}

export function control(text,id) {
  return element('button',text,{type:'button',id});
}

export function optionList(id,options) {
  const select = element('select','',{id});
  for (const [value,name] of options) {
    select.append(element('option',name,{value}));
  }
  return select;
}

export class HttpError extends Error {
  constructor(message,status,body=null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}

export async function api(path,options={}) {
  const response = await fetch(path,options);
  let body = null;
  try { body = await response.json(); } catch { /* 非 JSON 错误响应 */ }
  if (!response.ok) throw new HttpError(body?.error ?? '服务暂不可用',response.status,body);
  return body;
}

export function post(path,value) {
  return api(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(value)});
}

export function paint(canvas,shape,pixels,marks=[]) {
  if (pixels.length !== shape.width * shape.height) throw new Error('图块不完整');
  canvas.width = shape.width;
  canvas.height = shape.height;
  const context = canvas.getContext('2d');
  const frame = context.createImageData(shape.width,shape.height);
  for (let i = 0; i < pixels.length; i++) {
    const offset = i * 4;
    frame.data[offset] = pixels[i];
    frame.data[offset + 1] = pixels[i];
    frame.data[offset + 2] = pixels[i];
    frame.data[offset + 3] = 255;
  }
  context.putImageData(frame,0,0);
  context.lineWidth = 2;
  context.strokeStyle = '#ffce42';
  for (const mark of marks) {
    context.beginPath();
    context.arc(mark.x,mark.y,12,0,2 * Math.PI);
    context.stroke();
  }
}

export async function tileBytes(roll,shape) {
  const response = await fetch('/tiles/' + encodeURIComponent(roll) + '/' + encodeURIComponent(shape.id));
  if (!response.ok) throw new Error('无法读取图块');
  const pixels = new Uint8Array(await response.arrayBuffer());
  if (pixels.length !== shape.width * shape.height) throw new Error('图块尺寸不一致');
  return pixels;
}

export function position(canvas,clientX,clientY) {
  const box = canvas.getBoundingClientRect();
  const x = Math.floor((clientX - box.left) / box.width * canvas.width);
  const y = Math.floor((clientY - box.top) / box.height * canvas.height);
  return {
    x:Math.max(0,Math.min(canvas.width - 1,x)),
    y:Math.max(0,Math.min(canvas.height - 1,y)),
  };
}
