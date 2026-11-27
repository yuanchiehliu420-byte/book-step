'use strict';

const byId = (id) => document.getElementById(id);
const STORAGE_KEY = 'book-step-v1';
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const parentDialog = byId('parent');
let storageUnavailable = false;

function loadState() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
  } catch {
    return {};
  }
}

const restored = loadState();
let book = restored.book || DEFAULT_BOOK;
let minutes = restored.minutes || 20;
let cursor = restored.cursor || 0;
let rewardEnd = restored.rewardEnd || 0;
let customBook = Boolean(restored.book);
let reading = [];
let session = null;
let heard = '';
let draftPages = [];
let importing = false;

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      book: customBook ? book : null, minutes, cursor, rewardEnd
    }));
  } catch {
    storageUnavailable = true;
  }
}

function buildReading() {
  reading = book.pages.flatMap((page, pageIndex) => page.paragraphs.map((paragraph, index) => ({
    pageIndex, index, text: paragraph
  })));
  cursor = Math.max(0, Math.min(cursor, reading.length));
}

function render(message = '') {
  const current = reading[cursor];
  const complete = !current;
  byId('title').textContent = book.title;
  byId('intro').textContent = book.intro || '한 문단씩 읽고 마지막 쪽까지 가 보세요.';
  byId('progress').max = reading.length;
  byId('progress').value = cursor;
  byId('page-label').textContent = complete ? '읽기 완료' : `${current.pageIndex + 1} / ${book.pages.length}쪽`;
  const page = current && book.pages[current.pageIndex];
  byId('page-title').textContent = page?.title || '';
  byId('paragraph-label').textContent = page ? `${current.index + 1} / ${page.paragraphs.length} 문단` : '';
  byId('paragraph').textContent = current?.text || '마지막 문단까지 읽었어요.';
  byId('indicators').replaceChildren(...(page?.paragraphs || []).map((_, index) => {
    const dot = document.createElement('span');
    dot.className = 'dot' + (index < current.index ? ' done' : index === current.index ? ' active' : '');
    dot.setAttribute('aria-hidden', 'true');
    return dot;
  }));
  byId('read').hidden = complete;
  byId('read').disabled = Boolean(session) || !SpeechRecognition;
  byId('pause').hidden = !session;
  byId('restart-paragraph').hidden = complete || Boolean(session) || !heard;
  byId('voice-note').hidden = complete;
  byId('finish').hidden = !complete;
  byId('reward-info').textContent = `${minutes}분 보상 시간을 받을 수 있어요.`;
  byId('status').textContent = message || (storageUnavailable
    ? '이 브라우저에서는 창을 닫으면 진행이 저장되지 않을 수 있어요.'
    : current && !SpeechRecognition ? '이 브라우저에서는 음성인식을 사용할 수 없어요. Safari 또는 Chrome으로 열어 주세요.' : '');
  renderTimer();
}

function normalize(text) {
  return [...text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')];
}

// Ordered character coverage allows spacing and minor recognition errors.
function coversParagraph(expected, spoken) {
  const target = normalize(expected);
  const actual = normalize(spoken);
  if (!target.length || actual.length < Math.ceil(target.length * 0.82)
      || actual.length > target.length * 1.65 + 5) return false;
  const row = new Uint32Array(actual.length + 1);
  for (const char of target) {
    let diagonal = 0;
    for (let i = 1; i <= actual.length; i += 1) {
      const above = row[i];
      row[i] = char === actual[i - 1] ? diagonal + 1 : Math.max(above, row[i - 1]);
      diagonal = above;
    }
  }
  const coverage = row[actual.length] / target.length;
  const tailLength = Math.min(12, target.length);
  const tail = target.slice(-tailLength).join('');
  const ending = actual.slice(-(tailLength + 8)).join('');
  return coverage >= 0.87 && (tailLength < 6
    ? coverage === 1 : ending.includes(tail.slice(0, 5)) || ending.includes(tail.slice(-5)));
}

function stopReading() {
  const active = session;
  session = null;
  if (active) active.abort();
}

function startReading() {
  if (!SpeechRecognition || session || !reading[cursor]) return;
  const recognition = new SpeechRecognition();
  recognition.lang = 'ko-KR';
  recognition.continuous = true;
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;
  session = recognition;
  const target = reading[cursor].text;
  recognition.onresult = (event) => {
    if (session !== recognition) return;
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      if (event.results[i].isFinal) heard += ' ' + event.results[i][0].transcript;
    }
    if (coversParagraph(target, heard)) {
      cursor += 1;
      heard = '';
      stopReading();
      save();
      render(cursor === reading.length ? '책 읽기 성공!' : '잘 읽었어요! 읽기 버튼을 눌러 다음 문단으로 가요.');
      return;
    }
    if (normalize(heard).length > normalize(target).length * 1.65 + 5) {
      heard = '';
      stopReading();
      render('이 문단을 한 번 더 처음부터 읽어 볼까요?');
      return;
    }
    render('듣고 있어요. 문단 끝까지 읽어 주세요.');
  };
  recognition.onerror = (event) => {
    if (session !== recognition) return;
    session = null;
    const messages = {
      'not-allowed': '마이크 사용이 허용되지 않았어요. 보호자와 브라우저 설정을 확인해 주세요.',
      'service-not-allowed': '음성인식 사용이 허용되지 않았어요. 보호자와 기기 설정을 확인해 주세요.',
      'audio-capture': '마이크를 찾을 수 없어요. 마이크 연결을 확인해 주세요.',
      'network': '음성인식 연결이 끊겼어요. 인터넷을 확인한 뒤 다시 눌러 주세요.'
    };
    render(messages[event.error] || '소리가 잘 안 들렸어요. 읽기 버튼을 누르고 다시 읽어 주세요.');
  };
  recognition.onend = () => {
    if (session !== recognition) return;
    session = null;
    render('여기서 듣기가 멈췄어요. 이어 읽거나 문단을 처음부터 다시 읽을 수 있어요.');
  };
  try {
    recognition.start();
    render('듣고 있어요. 이 문단을 소리 내어 읽어 주세요.');
  } catch {
    session = null;
    render('마이크를 시작할 수 없어요. 브라우저 권한을 확인해 주세요.');
  }
}

function renderTimer() {
  const remaining = Math.max(0, Math.ceil((rewardEnd - Date.now()) / 1000));
  byId('reward').disabled = Boolean(rewardEnd);
  const min = Math.floor(remaining / 60);
  const sec = String(remaining % 60).padStart(2, '0');
  byId('timer').textContent = remaining ? `${min}:${sec}` : rewardEnd ? '보상 시간 끝!' : '';
}

function renderDraft() {
  byId('edit-pages').replaceChildren(...draftPages.map((text, index) => {
    const item = document.createElement('div');
    item.className = 'edit';
    const label = document.createElement('label');
    label.htmlFor = `draft-${index}`;
    label.textContent = `${index + 1}쪽 글자`;
    const input = document.createElement('textarea');
    input.id = label.htmlFor;
    input.value = text;
    input.oninput = () => { draftPages[index] = input.value; };
    const actions = document.createElement('div');
    actions.className = 'actions';
    const buttons = [['앞으로', -1], ['뒤로', 1], ['삭제', 0]];
    for (const [name, direction] of buttons) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'quiet';
      button.textContent = name;
      button.disabled = importing || index + direction < 0 || index + direction >= draftPages.length;
      button.onclick = () => {
        if (direction) {
          const other = index + direction;
          [draftPages[index], draftPages[other]] = [draftPages[other], draftPages[index]];
        } else draftPages.splice(index, 1);
        renderDraft();
      };
      actions.append(button);
    }
    item.append(label, input, actions);
    return item;
  }));
}

let ocrScript;
function loadOCR() {
  if (!ocrScript) {
    ocrScript = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.min.js';
      script.onload = resolve;
      script.onerror = () => { script.remove(); reject(new Error('OCR load failed')); };
      document.head.append(script);
    }).catch((error) => { ocrScript = null; throw error; });
  }
  return ocrScript;
}

async function scanPhotos(files) {
  if (!files.length || importing) return;
  importing = true;
  for (const id of ['photos', 'save', 'builtin', 'close-parent', 'add-page']) byId(id).disabled = true;
  renderDraft();
  const status = byId('ocr-status');
  status.textContent = '한글 인식 준비 중이에요. 처음에는 인터넷 연결이 필요해요.';
  let worker;
  let added = 0;
  let failed = 0;
  try {
    await loadOCR();
    worker = await window.Tesseract.createWorker('kor+eng');
    for (const [index, file] of files.entries()) {
      status.textContent = `사진 ${index + 1} / ${files.length} 읽는 중…`;
      try {
        const result = await worker.recognize(file);
        const preview = result.data.text.trim();
        if (!normalize(preview).length) throw new Error('No text');
        draftPages.push(preview);
        added += 1;
        renderDraft();
      } catch {
        failed += 1;
      }
    }
    status.textContent = `${added}쪽 추가했어요. 페이지 순서와 글자를 확인해 주세요.` +
      (failed ? ` ${failed}장은 읽지 못했어요. 밝은 곳에서 다시 찍거나 글자를 직접 입력해 주세요.` : '');
  } catch {
    status.textContent = '사진 인식을 시작하지 못했어요. 인터넷을 확인하거나 페이지 글을 직접 넣어 주세요.';
  } finally {
    if (worker) await worker.terminate().catch(() => {});
    importing = false;
    byId('photos').value = '';
    for (const id of ['photos', 'save', 'builtin', 'close-parent', 'add-page']) byId(id).disabled = false;
    renderDraft();
  }
}

function splitPage(rawText) {
  return rawText.trim().split(/\n\s*\n/).flatMap((paragraph) => {
    const clean = paragraph.replace(/\s+/g, ' ').trim();
    const sentences = clean.match(/[^.!?。！？]+[.!?。！？]*|[.!?。！？]+/g) || [];
    const sections = [];
    let section = '';
    for (const sentence of sentences) {
      for (const word of sentence.trim().split(/\s+/)) {
        if (section.length + word.length > 170 && section) {
          sections.push(section);
          section = '';
        }
        section = (section + ' ' + word).trim();
      }
    }
    if (section) sections.push(section);
    return sections.filter((text) => normalize(text).length);
  });
}

function applyBook(next, custom) {
  book = next;
  customBook = custom;
  cursor = 0;
  rewardEnd = 0;
  heard = '';
  buildReading();
}

byId('read').onclick = startReading;
byId('restart-paragraph').onclick = () => {
  heard = '';
  startReading();
};
byId('pause').onclick = () => {
  stopReading();
  render('쉬었다가 읽기 버튼을 눌러 이어 읽어요.');
};
byId('reward').onclick = () => {
  if (cursor !== reading.length || rewardEnd) return;
  rewardEnd = Date.now() + minutes * 60_000;
  save();
  renderTimer();
};
byId('open-parent').onclick = () => {
  stopReading();
  render();
  draftPages = customBook ? book.pages.map((page) => page.paragraphs.join('\n\n')) : [];
  byId('book-title').value = customBook ? book.title : '우리 집 책';
  byId('minutes').value = minutes;
  byId('ocr-status').textContent = '';
  byId('parent-status').textContent = '';
  renderDraft();
  parentDialog.showModal();
};
byId('close-parent').onclick = () => parentDialog.close();
parentDialog.oncancel = (event) => { if (importing) event.preventDefault(); };
byId('photos').onchange = (event) => scanPhotos([...event.target.files]);
byId('add-page').onclick = () => { draftPages.push(''); renderDraft(); };
byId('parent-form').onsubmit = (event) => {
  event.preventDefault();
  if (importing) return;
  const pages = draftPages.map((text, index) => ({title: `책 읽기 ${index + 1}쪽`, paragraphs: splitPage(text)}));
  if (pages.some((page) => !page.paragraphs.length)) {
    byId('parent-status').textContent = '글자가 비어 있는 페이지를 채우거나 삭제해 주세요.';
    return;
  }
  minutes = Number(byId('minutes').value);
  if (pages.length) {
    const nextTitle = byId('book-title').value.trim() || '우리 집 책';
    const changed = !customBook || nextTitle !== book.title ||
      JSON.stringify(pages.map((page) => page.paragraphs)) !== JSON.stringify(book.pages.map((page) => page.paragraphs));
    if (changed) applyBook({title: nextTitle, pages}, true);
  }
  save();
  parentDialog.close();
  render('설정을 저장했어요.');
};
byId('builtin').onclick = () => {
  if (!confirm('기본 동화로 돌아가고 읽기 진행을 처음부터 시작할까요?')) return;
  applyBook(DEFAULT_BOOK, false);
  save();
  parentDialog.close();
  render('기본 동화를 처음부터 읽을 수 있어요.');
};
setInterval(renderTimer, 1000);
buildReading();
render();
