import {element,control,optionList,api,post,position,tileBytes,paint} from './view.js';
import {createRecovery} from './recovery.js';

const root = document.querySelector('main');
const output = document.querySelector('#status');
const state = {roll:null,current:null,pixels:null,marks:[],selection:0,analysis:0};
let sending = false;
const canvas = element('canvas','',{id:'swatch','aria-label':'练习布面'});
const tiles = element('nav','',{id:'tiles','aria-label':'练习图块'});
const classify = optionList('classify',[['break','断纱'],['stain','污点'],['knot','结节']]);
const controls = element('section','',{class:'controls'});
const analysis = control('亮度分析','analysis-open');
const remove = control('撤销最后标记','undo');
const submit = control('提交复核','submit');
const review = control('教师复核','review-open');
const feedback = element('section','',{id:'workspace-tools'});
const student = element('input','',{id:'student',value:'student-demo',maxlength:60,'aria-label':'学生编号'});
const summary = element('output','标记 0 处',{id:'mark-count'});
const picture = element('section','',{class:'picture'});
picture.append(canvas);
controls.append(classify,analysis,remove,student,submit,summary);
if (document.body.dataset.station === 'review') controls.append(review);

const recovery = createRecovery({
  getRoll:() => state.roll,
  getStudent:() => student.value,
  setStudentValue:value => { student.value = value; },
  getMarks:() => state.marks,
  replaceMarks:marks => { state.marks = marks; },
  redraw,
  setStatus:text => { output.textContent = text; },
});
root.append(tiles,controls,picture,recovery.panel,feedback);

function redraw() {
  const busy = sending || recovery.isSubmitting();
  if (state.current && state.pixels) {
    paint(canvas,state.current,state.pixels,state.marks.filter(mark => mark.tile === state.current.id));
  }
  summary.textContent = '标记 ' + state.marks.length + ' 处';
  summary.dataset.amount = state.marks.length;
  remove.disabled = !state.marks.length || busy;
  submit.disabled = busy;
  student.disabled = busy;
}

async function selectTile(tile) {
  const selected = ++state.selection;
  ++state.analysis;
  state.current = tile;
  state.pixels = null;
  canvas.dataset.ready = 'false';
  feedback.replaceChildren();
  analysis.disabled = true;
  for (const button of tiles.querySelectorAll('button')) {
    button.setAttribute('aria-pressed',String(button.dataset.tile === tile.id));
  }
  output.textContent = '正在载入 ' + tile.id;
  performance.mark('tile-begin');
  try {
    const pixels = await tileBytes(state.roll.id,tile);
    if (selected !== state.selection) return;
    state.pixels = pixels;
    redraw();
    canvas.dataset.ready = 'true';
    canvas.dataset.tile = tile.id;
    analysis.disabled = false;
    recovery.noteTile(tile.id);
    output.textContent = '图块 ' + tile.id + ' 可标注';
    performance.mark('tile-end');
  } catch (error) {
    if (selected !== state.selection) return;
    canvas.dataset.ready = 'error';
    output.textContent = error.message;
  }
}

canvas.addEventListener('click',event => {
  if (!state.pixels || sending || recovery.isSubmitting()) return;
  const mark = {tile:state.current.id,kind:classify.value,
    ...position(canvas,event.clientX,event.clientY)};
  if (state.marks.length >= 120) {
    output.textContent = '每份练习最多 120 个标记';
    return;
  }
  if (!state.marks.some(item => item.tile === mark.tile && item.x === mark.x &&
      item.y === mark.y && item.kind === mark.kind)) {
    state.marks.push(mark);
    recovery.onMarksChanged();
    redraw();
  }
});

remove.addEventListener('click',() => {
  if (sending || recovery.isSubmitting()) return;
  state.marks.pop();
  recovery.onMarksChanged();
  redraw();
});

analysis.addEventListener('click',async () => {
  if (!state.pixels) return;
  const count = ++state.analysis;
  performance.mark('analysis-begin');
  try {
    const tool = await import('./tools/analysis.js');
    if (count !== state.analysis) return;
    tool.mountAnalysis(feedback,document.body.dataset.worker,state.current,state.pixels);
  } catch (error) {
    if (count === state.analysis) output.textContent = error.message;
  }
});

review.addEventListener('click',async () => {
  const count = ++state.analysis;
  performance.mark('review-begin');
  try {
    const tool = await import('./tools/reviewer.js');
    if (count !== state.analysis) return;
    tool.mountReview(feedback,state.roll);
  } catch (error) {
    if (count === state.analysis) output.textContent = error.message;
  }
});

student.addEventListener('change',() => {
  if (!sending) recovery.onStudentChanged();
});

submit.addEventListener('click',async () => {
  if (!state.roll || sending) return;
  sending = true;
  redraw();
  delete output.dataset.receipt;
  performance.mark('submit-begin');
  try {
    const receipt = await recovery.submitMain();
    output.dataset.receipt = receipt.id;
    output.textContent = '已提交 ' + receipt.marked + ' 个标记，回执 ' + receipt.id;
    performance.mark('submit-end');
  } catch (error) {
    output.textContent = error.message;
  } finally {
    sending = false;
    redraw();
  }
});

async function boot() {
  try {
    state.roll = await api('/api/roll');
    document.querySelector('#roll-title').textContent = state.roll.title;
    for (const tile of state.roll.tiles) {
      const choice = control(tile.id);
      choice.dataset.tile = tile.id;
      choice.addEventListener('click',() => selectTile(tile));
      tiles.append(choice);
    }
    const restored = recovery.hydrate();
    redraw();
    const initial = state.roll.tiles.find(tile => tile.id === restored.restoreTile) ?? state.roll.tiles[0];
    await selectTile(initial);
    if (canvas.dataset.ready !== 'true') throw new Error('首张图块无法显示');
    document.body.dataset.ready = 'true';
    performance.mark('studio-ready');
  } catch (error) {
    output.textContent = error.message;
    document.body.dataset.ready = 'error';
  }
}
void boot();
