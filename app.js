'use strict';

const byId = (id) => document.getElementById(id);
const STICKER_MS = 15 * 60_000;
const STICKERS_PER_GIFT = 10;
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
const builtInBooks = {moon: DEFAULT_BOOK, space: SPACE_BOOK, osvaldo: OSVALDO_BOOK};
let registeredBook = restored.registeredBook || restored.book || null;
let bookId = restored.bookId || (registeredBook ? 'custom' : 'moon');
const bookProgress = restored.bookProgress || {};
let book = bookId === 'custom' ? registeredBook : builtInBooks[bookId];
let minutes = restored.minutes || 20;
let cursor = restored.cursor || 0;
let viewedPage = null;
let rewardEnd = restored.rewardEnd || 0;
let stickers = restored.stickers || 0;
let completedReadingMs = restored.completedReadingMs || 0;
let currentBookMs = restored.currentBookMs || 0;
let currentParagraphMs = 0;
let customBook = bookId === 'custom';
let reading = [];
let session = null;
let heard = '';
let draftPages = [];
let importing = false;

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      registeredBook, bookId, bookProgress, minutes, cursor, rewardEnd,
      stickers, completedReadingMs, currentBookMs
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
  const browsing = viewedPage !== null;
  const pageIndex = viewedPage ?? current?.pageIndex ?? book.pages.length - 1;
  byId('previous-page').disabled = pageIndex === 0;
  byId('next-page').disabled = pageIndex === book.pages.length - 1;
  byId('return-to-reading').hidden = !browsing;
  byId('reset-reading').disabled = cursor === 0 && !session && !heard && !browsing;
  const bookChoice = byId('book-choice');
  const customOption = bookChoice.querySelector('option[value="custom"]');
  customOption.hidden = !registeredBook;
  customOption.disabled = !registeredBook;
  customOption.textContent = registeredBook?.title || '등록한 책';
  bookChoice.value = bookId;
  byId('title').textContent = book.title;
  byId('intro').textContent = book.intro || '한 문단씩 읽고 마지막 쪽까지 가 보세요.';
  byId('progress').max = reading.length;
  byId('progress').value = cursor;
  byId('page-label').textContent = complete && !browsing ? '읽기 완료' : `${pageIndex + 1} / ${book.pages.length}쪽`;
  const page = browsing || current ? book.pages[pageIndex] : null;
  byId('page-title').textContent = page?.title || '';
  byId('paragraph-label').textContent = browsing ? '책장 보기' : page ? `${current.index + 1} / ${page.paragraphs.length} 문단` : '';
  byId('paragraph').textContent = browsing ? page.paragraphs.join('\n\n') : current?.text || '마지막 문단까지 읽었어요.';
  byId('indicators').replaceChildren(...(browsing ? [] : page?.paragraphs || []).map((_, index) => {
    const dot = document.createElement('span');
    dot.className = 'dot' + (index < current.index ? ' done' : index === current.index ? ' active' : '');
    dot.setAttribute('aria-hidden', 'true');
    return dot;
  }));
  byId('read').hidden = complete || browsing;
  byId('read').disabled = Boolean(session) || !SpeechRecognition;
  byId('pause').hidden = !session;
  byId('finish-speaking').hidden = !session;
  byId('finish-speaking').disabled = false;
  byId('restart-paragraph').hidden = complete || browsing || Boolean(session) || !heard;
  byId('voice-note').hidden = complete || browsing;
  byId('finish').hidden = !complete;
  byId('reward-info').textContent = `${minutes}분 보상 시간을 받을 수 있어요.`;
  byId('status').textContent = message || (storageUnavailable
    ? '이 브라우저에서는 창을 닫으면 진행이 저장되지 않을 수 있어요.'
    : !browsing && current && !SpeechRecognition ? '이 브라우저에서는 음성인식을 사용할 수 없어요. Safari 또는 Chrome으로 열어 주세요.' : '');
  renderTimer();
  renderStickers();
}

function normalize(text) {
  return [...text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')];
}

// Compare in reading order and tolerate small recognition errors at either end.
function coversParagraph(expected, spoken) {
  const target = normalize(expected);
  const actual = normalize(spoken);
  if (!target.length || actual.length < Math.ceil(target.length * 0.80)
      || actual.length > target.length * 1.65 + 5) return false;
  const coverage = (reference, transcript) => {
    const row = new Uint32Array(transcript.length + 1);
    for (const char of reference) {
      let diagonal = 0;
      for (let i = 1; i <= transcript.length; i += 1) {
        const above = row[i];
        row[i] = char === transcript[i - 1] ? diagonal + 1 : Math.max(above, row[i - 1]);
        diagonal = above;
      }
    }
    return row[transcript.length] / reference.length;
  };
  if (target.length < 10) return coverage(target, actual) === 1;
  const edge = Math.min(18, Math.floor(target.length / 3));
  return coverage(target, actual) >= 0.82 &&
    coverage(target.slice(0, edge), actual.slice(0, edge + 6)) >= 0.66 &&
    coverage(target.slice(-edge), actual.slice(-edge - 6)) >= 0.66;
}

function advanceReading() {
  const oldPage = reading[cursor].pageIndex;
  cursor += 1;
  currentBookMs += currentParagraphMs;
  currentParagraphMs = 0;
  let earned = 0;
  if (cursor === reading.length) {
    completedReadingMs += currentBookMs;
    currentBookMs = 0;
    earned = Math.floor(completedReadingMs / STICKER_MS);
    stickers += earned;
    completedReadingMs %= STICKER_MS;
  }
  heard = '';
  stopReading();
  save();
  const next = reading[cursor];
  render(!next ? (earned ? `책을 다 읽고 스티커 ${earned}장을 받았어요!` : '책 읽기 성공!') : next.pageIndex !== oldPage
    ? '한 쪽을 다 읽었어요! 읽기 버튼을 눌러 다음 쪽으로 가요.'
    : '잘 읽었어요! 읽기 버튼을 눌러 다음 문단으로 가요.');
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
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;
  session = recognition;
  const target = reading[cursor].text;
  let interim = '';
  let submitted = false;
  let listeningSince = null;
  let lastTranscriptAt = null;
  const recordListeningTime = () => {
    if (listeningSince === null || lastTranscriptAt === null) return;
    currentParagraphMs += Math.max(0, lastTranscriptAt - listeningSince);
    listeningSince = null;
  };
  recognition.onstart = () => {
    if (session === recognition) listeningSince = performance.now();
  };
  recognition.onresult = (event) => {
    if (session !== recognition) return;
    interim = '';
    for (let i = 0; i < event.results.length; i += 1) {
      const result = event.results[i];
      if (!result.isFinal) interim += ' ' + result[0].transcript;
      else if (i >= event.resultIndex) heard += ' ' + result[0].transcript;
    }
    if (event.resultIndex < event.results.length) lastTranscriptAt = performance.now();
    if (coversParagraph(target, heard) || (submitted && coversParagraph(target, heard + interim))) {
      recordListeningTime();
      advanceReading();
      return;
    }
    render('말소리가 들려요. 문단 끝까지 읽고 필요하면 ‘다 읽었어요’를 눌러요.');
  };
  byId('finish-speaking').onclick = () => {
    if (session !== recognition || submitted) return;
    submitted = true;
    if (coversParagraph(target, heard + interim)) {
      recordListeningTime();
      advanceReading();
      return;
    }
    recordListeningTime();
    recognition.stop();
    byId('finish-speaking').disabled = true;
    byId('status').textContent = '읽은 내용을 확인하고 있어요.';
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
    if (coversParagraph(target, heard + interim)) {
      recordListeningTime();
      advanceReading();
      return;
    }
    session = null;
    if (heard.trim() || interim.trim()) recordListeningTime();
    heard += interim;
    if (submitted || normalize(heard).length >= normalize(target).length * 0.80) {
      heard = '';
      currentParagraphMs = 0;
      render('문단을 확인하지 못했어요. 읽기 버튼을 누르고 이 문단만 다시 읽어 주세요.');
    } else {
      render(heard.trim()
        ? '듣기가 잠깐 멈췄어요. 읽기 버튼을 누르고 멈춘 곳부터 이어 읽어요.'
        : '말소리를 확인하지 못했어요. 읽기 버튼을 누른 뒤 다시 읽어 주세요.');
    }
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
  byId('read-again').disabled = remaining > 0;
  const min = Math.floor(remaining / 60);
  const sec = String(remaining % 60).padStart(2, '0');
  byId('timer').textContent = remaining ? `${min}:${sec}` : rewardEnd ? '보상 시간 끝!' : '';
}

function renderStickers() {
  const gifts = Math.floor(stickers / STICKERS_PER_GIFT);
  const stars = Array.from({length: STICKERS_PER_GIFT}, (_, index) =>
    index < stickers ? '⭐' : '☆'
  );
  byId('stickers').textContent = stars.join(' ');
  byId('sticker-count').textContent = `${stickers}장`;
  const seconds = Math.floor(completedReadingMs / 1000);
  const currentMinutes = Math.floor(currentBookMs / 60_000);
  const bookTime = currentMinutes ? ` · 이번 책 ${currentMinutes}분` : '';
  byId('sticker-time').textContent = `다음 스티커 진행 ${Math.floor(seconds / 60)}분 ${seconds % 60}초 / 15분${bookTime}`;
  byId('gift-ready').hidden = gifts === 0;
  byId('record-gift').disabled = gifts === 0;
  byId('gift-count').textContent = gifts ? `지급할 선물 ${gifts}개 · 선물 하나에 스티커 10장 사용` : '아직 지급할 선물이 없어요.';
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
  viewedPage = null;
  rewardEnd = 0;
  currentBookMs = 0;
  currentParagraphMs = 0;
  heard = '';
  buildReading();
}

function switchBook(nextId) {
  if (nextId === bookId) return;
  const nextBook = nextId === 'custom' ? registeredBook : builtInBooks[nextId];
  if (!nextBook) return;
  stopReading();
  bookProgress[bookId] = {cursor, rewardEnd, currentBookMs};
  bookId = nextId;
  applyBook(nextBook, nextId === 'custom');
  const progress = bookProgress[nextId];
  if (progress) {
    ({cursor, rewardEnd, currentBookMs} = progress);
    buildReading();
  }
  save();
  render();
}

byId('book-choice').onchange = (event) => switchBook(event.target.value);
function turnPage(direction) {
  const currentPage = viewedPage ?? reading[cursor]?.pageIndex ?? book.pages.length - 1;
  const nextPage = currentPage + direction;
  if (nextPage < 0 || nextPage >= book.pages.length) return;
  stopReading();
  viewedPage = nextPage;
  render();
}

byId('previous-page').onclick = () => turnPage(-1);
byId('next-page').onclick = () => turnPage(1);
byId('return-to-reading').onclick = () => {
  viewedPage = null;
  render();
};
byId('read').onclick = startReading;
byId('restart-paragraph').onclick = () => {
  heard = '';
  currentParagraphMs = 0;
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
byId('reset-reading').onclick = () => {
  if (!confirm('이 책의 낭독 진도와 이번 읽기 시간을 초기화할까요? 모은 스티커는 유지돼요.')) return;
  stopReading();
  applyBook(book, customBook);
  save();
  render('첫 쪽 첫 문단부터 다시 읽을 수 있어요.');
};
byId('read-again').onclick = () => {
  if (cursor !== reading.length || rewardEnd > Date.now()) return;
  applyBook(book, customBook);
  save();
  render('첫 쪽부터 다시 읽을 수 있어요.');
};
byId('record-gift').onclick = () => {
  if (stickers < STICKERS_PER_GIFT || !confirm('선물 1개를 지급하고 스티커 10장을 사용할까요?')) return;
  stickers -= STICKERS_PER_GIFT;
  save();
  renderStickers();
  byId('parent-status').textContent = '선물 지급을 기록했어요.';
};
byId('open-parent').onclick = () => {
  stopReading();
  render();
  draftPages = registeredBook ? registeredBook.pages.map((page) => page.paragraphs.join('\n\n')) : [];
  byId('book-title').value = registeredBook?.title || '우리 집 책';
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
    const changed = !registeredBook || nextTitle !== registeredBook.title ||
      JSON.stringify(pages.map((page) => page.paragraphs)) !== JSON.stringify(registeredBook.pages.map((page) => page.paragraphs));
    if (changed) {
      registeredBook = {title: nextTitle, pages};
      delete bookProgress.custom;
      if (customBook) applyBook(registeredBook, true);
      else switchBook('custom');
    }
  }
  save();
  parentDialog.close();
  render('설정을 저장했어요.');
};
byId('builtin').onclick = () => {
  switchBook('moon');
  parentDialog.close();
};
document.addEventListener('visibilitychange', () => {
  if (document.hidden && session) {
    stopReading();
    render('다시 읽으려면 읽기 버튼을 눌러요.');
  }
});
setInterval(renderTimer, 1000);
buildReading();
render();
