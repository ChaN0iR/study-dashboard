(() => {
  "use strict";
  const C = window.CONFIG;
  const $ = (id) => document.getElementById(id);
  const qs = new URLSearchParams(location.search);
  const DEMO = qs.get("demo") === "1";
  if (DEMO) {
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.origin !== location.origin || url.pathname.startsWith("/api/")) return Promise.reject(new Error("DEMO_NETWORK_BLOCKED"));
      return nativeFetch(input, init);
    };
  }
  if (qs.get("api")) localStorage.setItem("apiBase", qs.get("api"));
  const apiBase = () => (localStorage.getItem("apiBase") || C.API_BASE || "").replace(/\/+$/, "");

  let state = { tasks: [], lessons: [], record: null, today: "", examDate: null };
  const pendingTaskWrites = new Set();
  const pendingLessonWrites = new Set();
  let xpVerified = false;
  let activeScheduleSlots = [];
  let activeScheduleSlot = null;
  let activeScheduleKey = "";
  let rescheduleProposal = null;
  let rescheduleApproving = false;
  let focusApi = { activeSubject: () => null, isBusy: () => false, startForSubject: () => {}, stop: () => {} };

  // Single exam-date calendar helpers: countdown, exam week, and reschedule previews share one source.
  const DAY_MS = 86400000;
  const shiftIsoDate = (iso, days) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
  const mondayOf = (iso) => shiftIsoDate(iso, -((new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7));
  const weekNumberOf = (weekStart) => `W${String(1 + Math.round((Date.parse(`${weekStart}T00:00:00Z`) - Date.parse("2026-10-12T00:00:00Z")) / (7 * DAY_MS))).padStart(2, "0")}`;
  function activeExamDate() {
    return typeof state.examDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(state.examDate) ? state.examDate : C.EXAM_DATE;
  }
  function examCalendar(dateStr = activeExamDate()) {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
    const [, m, d] = dateStr.split("-").map(Number);
    const examWeekStart = mondayOf(dateStr);
    const bufferWeekStart = shiftIsoDate(examWeekStart, -7);
    return {
      date: dateStr, monthDay: `${m}/${d}`, zhDate: `${m} 月 ${d} 日`,
      examWeekStart, examWeekLabel: weekNumberOf(examWeekStart),
      bufferWeekStart, bufferWeekLabel: weekNumberOf(bufferWeekStart),
    };
  }
  function renderCountdown() {
    const el2 = $("countdown");
    const exam = examCalendar();
    if (!el2 || !exam) return;
    const today = state.today || taipeiNow().date;
    const days = Math.round((Date.parse(`${exam.date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);
    el2.replaceChildren(...(days > 0
      ? [Object.assign(document.createElement("span"), { className: "dl", textContent: `倒數 ${days} 天` }),
         Object.assign(document.createElement("span"), { className: "ds", textContent: `${days} 天` })]
      : days === 0 ? [document.createTextNode("今天考試")] : []));
    const link = $("exam-link");
    if (link && C.EXAM_NOTICE_URL) link.href = C.EXAM_NOTICE_URL;
  }

  // ---------- helpers ----------
  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") n.className = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (k === "disabled") n.disabled = v === true;
      else n.setAttribute(k, v);
    }
    for (const k of kids.flat()) if (k != null) n.append(k);
    return n;
  }
  const ankiCall = (action, params) => fetch("http://127.0.0.1:8765", { method: "POST", body: JSON.stringify({ action, version: 6, params: params || {} }) })
    .then((r) => r.json()).then((j) => { if (j.error) throw new Error(j.error); return j.result; });
  function ankiBadge() {
    if (DEMO || /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || "")) return;
    ankiCall("findCards", { query: "is:due" }).then((ids) => {
      const a = $("anki-link"); let b = a.querySelector(".badge");
      if (!b) { b = document.createElement("span"); b.className = "badge"; a.append(b); }
      b.textContent = ids.length > 99 ? "99+" : ids.length; b.hidden = !ids.length;
    }).catch(() => {});
  }
  function toast(msg) {
    const t = $("toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2400);
  }
  const fmtYpt = (h, m) => {
    const total = Math.round((Number(h) || 0) * 60 + (Number(m) || 0));
    return `${Math.floor(total / 60)}時${String(total % 60).padStart(2, "0")}分`;
  };
  function taipeiNow() {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Taipei", hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", weekday: "short",
    }).formatToParts(new Date()).map((x) => [x.type, x.value]));
    const h = Number(p.hour) % 24;
    return { date: `${p.year}-${p.month}-${p.day}`, min: h * 60 + Number(p.minute), wd: p.weekday };
  }
  const toMin = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const fromMin = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

  // ---------- API (real or demo) ----------
  let demoDb = null;
  function demoInit() {
    const d = taipeiNow().date;
    const now = Date.now();
    const exam = examCalendar(C.EXAM_DATE);
    demoDb = {
      today: d,
      examDate: exam?.date || C.EXAM_DATE,
      tasks: [
        { id: "t1", title: "Anki：清完到期卡＋新卡 20 張", done: true, skipped: false, source: "今日", order: 1, estimatedMinutes: 20 },
        { id: "t2", title: "普化先修 第02-1堂＋講義練習題", done: false, skipped: false, source: "今日", order: 2, type: "初學", estimatedMinutes: 80, relatedSubjects: ["化學"], relatedCourses: ["普化先修"] },
        { id: "t2s", title: "複習週期表錯題 2 題", done: false, skipped: false, source: "今日", order: 3, type: "複習", estimatedMinutes: 8, relatedSubjects: ["化學"], relatedCourses: ["普化先修"] },
        { id: "t3", title: "生化先修 第01-2堂", done: false, skipped: false, source: "今日", order: 4, type: "初學", estimatedMinutes: 82, relatedSubjects: ["生化"], relatedCourses: ["生化先修"] },
        { id: "t3s", title: "複習胺基酸性質速測", done: false, skipped: false, source: "今日", order: 5, type: "複習", estimatedMinutes: 8, relatedSubjects: ["生化"], relatedCourses: ["生化先修"] },
        { id: "t4", title: "複習物理先修 第01-1堂（約 45 分）", done: false, skipped: false, source: "今日", order: 6, type: "複習", estimatedMinutes: 45, relatedSubjects: ["物理"], relatedCourses: ["物理先修"] },
        { id: "t4s", title: "複習力矩錯題 1 題", done: false, skipped: false, source: "今日", order: 7, type: "複習", estimatedMinutes: 8, relatedSubjects: ["物理"], relatedCourses: ["物理先修"] },
        { id: "t5", title: "重量訓練＋洗澡", done: false, skipped: false, source: "今日", order: 8, type: "生活" },
        { id: "t6", title: "英文主課 第02-1堂 前半", done: false, skipped: false, source: "推薦", order: 9, type: "初學", estimatedMinutes: 45, relatedSubjects: ["英文"], relatedCourses: ["英文主課"] },
        { id: "t6s", title: "複習易錯單字 15 個", done: false, skipped: false, source: "今日", order: 10, type: "複習", estimatedMinutes: 8, relatedSubjects: ["英文"], relatedCourses: ["英文主課"] },
        { id: "t7", title: "錯題回顧：普化先修 第01堂", done: false, skipped: false, source: "今日", order: 11, type: "複習", estimatedMinutes: 15, relatedSubjects: ["化學"], relatedCourses: ["普化先修"] },
        { id: "t8", title: "填 YPT 小時／分鐘＋心得＋重點", done: false, skipped: false, source: "今日", order: 12, type: "生活" },
        { id: "t9", title: "生物學 第05-1堂", done: false, skipped: true, source: "備用", order: 13, relatedSubjects: ["生物"], relatedCourses: ["生物學"] },
      ],
      record: { id: "r1", hours: 1, minutes: 40, ypt: "1h40m", review: "示範資料：早上順，下午亂。", points: "化學：週期表", mood: "普通", completion: null },
      courseStats: [
        { course: "普化先修", subject: "化學", subjects: ["化學"], total: 24, done: 2, order: 1, nextUpcoming: { title: "普化先修 第02-1堂", weekStart: d } },
        { course: "生化先修", subject: "生化", subjects: ["生化"], total: 20, done: 1, order: 2, nextUpcoming: { title: "生化先修 第01-2堂", weekStart: d } },
        { course: "物理先修", subject: "物理", subjects: ["物理"], total: 18, done: 1, order: 3, nextUpcoming: { title: "物理先修 第01-2堂", weekStart: d } },
        { course: "生物學", subject: "生物", subjects: ["生物"], total: 36, done: 8, order: 4, nextUpcoming: { title: "生物學 第05-1堂", weekStart: d } },
        { course: "英文主課", subject: "英文", subjects: ["英文"], total: 24, done: 2, order: 5, nextUpcoming: { title: "英文主課 第02-1堂", weekStart: d } },
      ],
      lessons: [
        { id: "l1", course: "普化先修", title: "普化先修 第01-1堂", done: true, doneDate: d, status: "完成", subject: "化學", minutes: 80, week: "W01", weekStart: "2026-10-12", reviews: 1, order: 1 },
        { id: "l2", course: "普化先修", title: "普化先修 第02-1堂", done: false, status: "未開始", subject: "化學", minutes: 82, week: "W10", weekStart: d, reviews: 0, order: 2 },
        { id: "l3", course: "生化先修", title: "生化先修 第01-2堂", done: false, status: "未開始", subject: "生化", minutes: 82, week: "W10", weekStart: d, reviews: 0, order: 3 },
        { id: "l4", course: "物理先修", title: "物理先修 第01-1堂", done: true, status: "完成", subject: "物理", minutes: 45, week: "W01", weekStart: "2026-10-12", reviews: 0, order: 4 },
        { id: "l5", course: null, title: "補充講義（尚未指定課程）", done: false, status: "未開始", subject: "化學", minutes: 30, week: "W10", weekStart: d, reviews: 0, order: 5 },
      ],
      reschedule: exam ? {
        id: "demo-reschedule-1", state: "pending", expiresAt: `${exam.date}T23:59:59+08:00`,
        reason: `示範：以 ${exam.monthDay} 筆試為基準，避開 ${exam.examWeekStart} 考試週，移至考前週。`,
        items: [{
          id: "l2", title: "普化先修 第02-1堂", estimatedMinutes: 82,
          before: { week: exam.examWeekLabel, weekStart: exam.examWeekStart },
          after: { week: exam.bufferWeekLabel, weekStart: exam.bufferWeekStart },
          reason: `避開 ${exam.monthDay} 考試週，提前至考前週。`,
        }],
      } : null,
      focus: {
        now, today: d, active: null, todayDoneSec: 6000,
        sessions: [
          { id: "demo-focus-chem", status: "完成", start: now - 7200000, end: now - 3600000, acc: 3600, subject: "化學", date: d },
          { id: "demo-focus-eng", status: "完成", start: now - 3000000, end: now - 600000, acc: 2400, subject: "英文", date: d },
        ],
        history: [], days: [{ date: d, sec: 6000, count: 2 }],
      },
    };
  }
  async function api(path, body, connection) {
    if (DEMO) {
      if (!demoDb) demoInit();
      await new Promise((r) => setTimeout(r, 120));
      const [, , kind, id] = path.split("/");
      const db = demoDb;
      if (kind === "reschedule") {
        if (!body) return { proposal: structuredClone(db.reschedule) };
        if (id !== db.reschedule.id || body.approve !== true) throw new Error("DEMO_API_UNSUPPORTED:" + path);
        db.reschedule = { ...db.reschedule, state: "applied" };
        return { proposal: structuredClone(db.reschedule) };
      }
      if (kind === "focus") {
        const f = db.focus, at = Date.now();
        const complete = () => {
          const a = f.active;
          if (!a) return;
          const acc = Math.max(0, a.acc + (a.status === "進行中" && a.start ? Math.round((at - a.start) / 1000) : 0));
          const done = { ...a, acc, end: at, status: "完成" };
          f.sessions.push(done); f.history.unshift(done); f.todayDoneSec += acc; f.active = null; f.now = at;
          const day = f.days.find((x) => x.date === f.today);
          if (day) { day.sec += acc; day.count++; }
        };
        if (!body) { f.now = at; return structuredClone(f); }
        if (body.action === "start" || body.action === "switch") {
          if (body.action === "switch") complete();
          if (!f.active) f.active = { id: `demo-focus-${at}`, status: "進行中", start: at, acc: 0, subject: body.subject || null, date: f.today };
        } else if (body.action === "stop") complete();
        else if (body.action === "pause" && f.active?.status === "進行中") {
          f.active = { ...f.active, acc: f.active.acc + Math.max(0, Math.round((at - f.active.start) / 1000)), start: null, status: "暫停" };
        } else if (body.action === "resume" && f.active?.status === "暫停") {
          f.active = { ...f.active, start: at, status: "進行中" };
        } else if (body.action !== "start" && body.action !== "switch") {
          throw new Error(`DEMO_API_UNSUPPORTED:${path}:${body.action}`);
        }
        f.now = at;
        return structuredClone(f);
      }
      if (kind === "state") return structuredClone(db);
      if (kind === "task") { const t = db.tasks.find((x) => x.id === id); if ("done" in body) t.done = body.done; if ("skip" in body) t.skipped = body.skip; return t; }
      if (kind === "lesson") { const l = db.lessons.find((x) => x.id === id); if ("done" in body) { l.done = body.done; l.status = body.done ? "完成" : "未開始"; l.doneDate = body.done ? taipeiNow().date : null; } if (body.review) l.reviews++; return l; }
      if (kind === "record") {
        const r = db.record || (db.record = { id: "r1" });
        if ("hours" in body) r.hours = body.hours; if ("minutes" in body) r.minutes = body.minutes;
        if ("心得" in body) r.review = body["心得"]; if ("運動" in body) r.workout = body["運動"]; if ("重點" in body) r.points = body["重點"]; if ("心情" in body) r.mood = body["心情"];
        r.ypt = fmtYpt(r.hours, r.minutes); return r;
      }
      if (kind === "note") return { id: "n1", title: body.title };
      throw new Error(`DEMO_API_UNSUPPORTED:${path}`);
    }
    const base = connection?.base ?? apiBase();
    if (!base) throw new Error("NO_API");
    const key = connection?.key ?? localStorage.getItem("appKey");
    if (!key) throw new Error("NO_KEY");
    const res = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { "x-app-key": key, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      ...(connection ? { signal: connection.signal, redirect: "error" } : {}),
    });
    if (res.status === 401) {
      if (!connection && apiBase() === base && localStorage.getItem("appKey") === key) localStorage.removeItem("appKey");
      throw new Error("BAD_KEY");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const error = new Error(data.error || `HTTP ${res.status}`); error.status = res.status; throw error; }
    return data;
  }

  // ---------- render ----------
  function scheduleSlots(now) {
    const rest = ["Sun", "Thu"].includes(String(now.wd || "").slice(0, 3));
    return rest ? C.SCHEDULE.map((x) => x.name === "重量訓練＋洗澡" ? { ...x, name: "輕度運動", keys: ["運動", "步數", "散步"] } : x) : C.SCHEDULE;
  }
  function renderNow() {
    const now = taipeiNow();
    const box = $("now"); box.replaceChildren();
    const slots = activeScheduleSlots = scheduleSlots(now);
    const idx = slots.findIndex((s) => now.min >= toMin(s.start) && now.min < toMin(s.end));
    const slot = activeScheduleSlot = idx >= 0 ? slots[idx] : null;
    activeScheduleKey = `${now.date}|${slot?.start || "none"}|${slot?.name || ""}`;
    if (idx >= 0) {
      const left = toMin(slot.end) - now.min;
      const pct = ((now.min - toMin(slot.start)) / (toMin(slot.end) - toMin(slot.start))) * 100;
      const nx = slots[idx + 1];
      box.append(
        el("div", { class: "now-head" }, el("h2", {}, "現在"), el("span", { class: "now-time" }, `${slot.start}–${slot.end}`)),
        el("div", { class: "now-main" },
          el("div", { class: "now-name" }, slot.name),
          el("div", { class: "now-left" }, `剩 ${left} 分鐘`)),
        el("div", { class: "bar" }, el("i", { style: `width:${pct.toFixed(0)}%` })),
        el("div", { class: "now-next" }, nx ? `下一段 · ${nx.start} ${nx.name}` : `${C.BED} 上床`));
    } else {
      const next = slots.find((s) => toMin(s.start) > now.min);
      const late = now.min >= toMin(C.BED) || now.min < toMin(C.WAKE);
      box.append(
        el("div", { class: "now-head" }, el("h2", {}, "現在"), el("span", { class: "now-time" }, next ? `下一段 · ${next.start} ${next.name}` : `${C.WAKE} 起床`)),
        el("div", { class: "now-main" }, el("div", { class: "now-name" }, late ? "休息／睡覺" : "空檔")));
    }
    if (slot?.tips?.length) box.append(el("ul", { class: "list now-tips" }, slot.tips.map((x) => el("li", { class: "item" }, el("div", { class: "t" }, x)))));
  }

  const TASK_TAG_STYLES = { "預習": "tag-prestudy", "初學": "tag-learn", "複習": "tag-review", "週複習": "tag-review", "練習": "tag-practice", "推薦": "tag-recommended", "備用": "tag-backup", "生活": "tag-neutral" };
  const SUBJECT_MARKS = { "化學": "🧪", "生化": "🧬", "生物": "🦠", "物理": "⚛️", "英文": "🔤", "Anki": "🗂️" };
  const SUBJECT_PATTERNS = { "化學": /化學|普化|有機/, "生化": /生化/, "生物": /生物/, "物理": /物理/, "英文": /英文|英語/ };
  const FIXED_COURSE_WINDOWS = { "化學": "08:30–12:00", "生物": "13:30–15:30", "生化": "13:30–15:30", "物理": "15:45–16:30", "英文": "19:00–20:00" };
  function mapFixedCourseSlot(subjects, slots) {
    const uniqueSubjects = [...new Set((Array.isArray(subjects) ? subjects : []).filter(Boolean))];
    const windows = new Set(uniqueSubjects.map((subject) => FIXED_COURSE_WINDOWS[subject]));
    if (!uniqueSubjects.length || windows.size !== 1 || windows.has(undefined)) return { slot: null, reason: "科目缺失或跨時段，未配時" };
    const [start, end] = [...windows][0].split("–");
    const slot = slots.find((item) => item.start === start && item.end === end) || null;
    return { slot, reason: slot ? "" : "固定時段缺失，未配時" };
  }
  function taskSubject(t) {
    const title = String(t.title || "");
    const direct = Object.entries(SUBJECT_PATTERNS).filter(([, pattern]) => pattern.test(title)).map(([subject]) => subject);
    const linked = [...new Set((Array.isArray(t.relatedSubjects) ? t.relatedSubjects : []).filter((s) => SUBJECT_MARKS[s]))];
    if (direct.length > 1 || linked.length > 1 || (direct.length === 1 && linked.length === 1 && direct[0] !== linked[0])) return null;
    if (direct.length === 1) return direct[0];
    if (linked.length === 1) return linked[0];
    if (/anki/i.test(title)) return "Anki";
    return null;
  }
  function isLifeTask(t) {
    const title = String(t.title || "");
    return String(t.type || "").trim() === "生活" || /^(早餐|午餐|晚餐|用餐|飯後散步|散步|步數|肌酸|蛋白粉|重量訓練|重訓|運動|洗澡|晚間簡單整理|簡單清潔|清潔收尾|睡前|收尾|甘胺酸|YPT|填\s*YPT)(?:[｜|：:\s＋+・]|$)/i.test(title);
  }
  const STUDY_TASK_TYPES = new Set(["預習", "初學", "複習", "週複習", "練習"]);
  const DIFFICULTY_FACTORS = { "簡單": 0.75, "標準": 1, "困難": 1.5 };
  const EXPLICIT_STUDY_TASK = /看課|上課|練習|錯題|訂正|精讀|單字|字彙|閱讀|測驗|預習|到期卡|自測|背誦|解題|做題|新卡|複習|回顧|第\s*\d+(?:\s*[-－]\s*\d+)?\s*堂|(?:看|上|觀看)微課|微課.*(?:觀看|看課|上課|第\s*\d+|堂|單元|練習|複習)|(?:看|觀看|上)影片|影片.*(?:觀看|課程|第\s*\d+|堂|單元|練習|複習)/i;
  const ADMIN_ONLY_TASK = /^(設定|整理牌組|整理資料|整理檔案|同步|匯入|匯出|登入|排程|安排|管理)(?:[｜|：:\s＋+]|$)/;
  const ADMIN_OPERATION = /登入|帳號|密碼|安裝|設定|同步|匯入|匯出|排程|安排|管理/;
  function isStudyTask(t) {
    const title = String(t.title || "").trim();
    if (!title || isLifeTask(t) || ADMIN_ONLY_TASK.test(title)) return false;
    const explicitStudy = EXPLICIT_STUDY_TASK.test(title);
    if (ADMIN_OPERATION.test(title) && !explicitStudy) return false;
    if (STUDY_TASK_TYPES.has(String(t.type || ""))) return true;
    return explicitStudy;
  }
  function coursePointAllocation(tasks, today = state.today) {
    const byCourse = new Map();
    let totalRaw = 0, unassignedRaw = 0, eligibleTasks = 0, unscoredTasks = 0, undatedTasks = 0;
    for (const t of TaskPolicy.uniqueTasks(tasks, today)) {
      if (t.done !== true || t.skipped === true || !isStudyTask(t)) continue;
      if (!today || t.date !== today || t.carryover === true) { undatedTasks++; continue; }
      const minutes = Number(t.estimatedMinutes);
      const factor = DIFFICULTY_FACTORS[t.difficulty];
      if (!Number.isFinite(minutes) || minutes <= 0 || !Number.isFinite(factor)) { unscoredTasks++; continue; }
      const points = 10 * minutes * factor / 30;
      totalRaw += points;
      eligibleTasks++;
      const courses = [...new Set((Array.isArray(t.relatedCourses) ? t.relatedCourses : [])
        .filter((course) => typeof course === "string" && course.trim())
        .map((course) => course.trim()))];
      if (!courses.length) { unassignedRaw += points; continue; }
      const share = points / courses.length;
      for (const course of courses) byCourse.set(course, (byCourse.get(course) || 0) + share);
    }
    return { byCourse, eligibleTasks, unscoredTasks, totalRaw, total: Math.round(totalRaw), unassignedRaw, undatedTasks };
  }
  const formatPoints = (points) => Number((Number(points) || 0).toFixed(1));
  function taskStages(t) {
    const title = String(t.title || "");
    const type = String(t.type || "").trim();
    if (STUDY_TASK_TYPES.has(type)) return [type];
    const stages = [];
    if (/預習|課前/.test(title)) stages.push("預習");
    if (/初學|入門|新卡|新單字|首次/.test(title)) stages.push("初學");
    if (/複習|回顧|錯題|到期卡/.test(title)) stages.push("複習");
    if (/練習題|練習|題目|做題|解題/.test(title)) stages.push("練習");
    return stages;
  }
  function taskSummary(t) {
    const original = String(t.title || "");
    let title = original.replace(/[\u{1F000}-\u{1FAFF}\u2600-\u27BF\uFE0F]/gu, "").replace(/\s+/g, " ").trim();
    if (!title) return "未命名任務";
    const type = String(t.type || "").trim();
    if (STUDY_TASK_TYPES.has(type)) {
      const escaped = type.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const withoutRepeatedType = title.replace(new RegExp(`^${escaped}(?=$|[\\s：:｜|＋+])\\s*[：:｜|]?\\s*`), "").trim();
      if (withoutRepeatedType) title = withoutRepeatedType;
    }
    const subject = taskSubject(t);
    if (subject) {
      const escapedSubject = subject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const repeatedSubject = title.match(new RegExp(`^${escapedSubject}\\s*[｜|:：]\\s*`, subject === "Anki" ? "i" : ""));
      if (repeatedSubject) {
        const withoutRepeatedSubject = title.slice(repeatedSubject[0].length).trim();
        if (withoutRepeatedSubject) title = withoutRepeatedSubject;
      }
    }
    if (subject === "Anki") {
      title = title.replace(/^Anki\s*[：:｜|]\s*/i, "") || title;
      title = title.replace(/^清完到期卡/, "清到期").replace(/新卡\s*(\d+)\s*張/, "新卡$1");
    }
    title = title.replace(/^填\s*YPT\s*小時\s*[／/]\s*分鐘/, "填 YPT 時間");

    const lesson = title.match(/第\s*(\d+(?:\s*[-－]\s*\d+)?)\s*堂/);
    if (lesson) {
      const prefix = title.slice(0, lesson.index).trim();
      const knownPrefix = /^(?:(?:預習|初學|複習|週複習|錯題回顧|錯題|回顧|課前)\s*[：:｜|]?\s*)*(?:(?:化學|普化|有機|生化|生物學?|物理|英文|英語)\s*(?:先修|主課)?\s*)*$/u;
      if (knownPrefix.test(prefix)) {
        const cue = /錯題/.test(prefix) ? "錯題" : /有機/.test(prefix) ? "有機" : "";
        let suffix = title.slice(lesson.index + lesson[0].length).replace(/\s+/g, "")
          .replace(/[（(]\s*(約?\s*\d+\s*分)\s*[）)]/g, "$1");
        if (taskStages(t).includes("練習")) suffix = suffix.replace(/^＋講義練習題/, "＋講義題");
        const lessonLabel = lesson[0].replace(/\s+/g, "").replace(/^第/, "");
        title = `${cue}${lessonLabel}${suffix}`;
      }
    }
    return title;
  }
  function taskSlotScore(t, slot) {
    const title = String(t.title || "").toLocaleLowerCase();
    const related = Array.isArray(t.relatedSubjects) ? t.relatedSubjects.map((s) => String(s).toLocaleLowerCase()) : [];
    const keys = [...new Set((Array.isArray(slot?.keys) ? slot.keys : []).map((key) => String(key || "").trim()).filter(Boolean))];
    let score = 0;
    for (const key of keys) {
      const normalized = key.toLocaleLowerCase();
      if (title.includes(normalized) || related.includes(normalized)) score += 10 + [...normalized].length;
    }
    const slotParts = String(slot?.name || "").split(/[＋+／/、・]/).map((part) => part.trim().toLocaleLowerCase()).filter(Boolean);
    const leadingMatch = slotParts[0] && title.startsWith(slotParts[0]) ? slotParts[0] : "";
    if (leadingMatch) score += 50 + [...leadingMatch].length;
    return score;
  }
  function taskScheduledSlot(t, slots) {
    const value = t.scheduledTime;
    // Only a missing/blank field may use legacy title/subject inference.
    if (value == null || (typeof value === "string" && !value.trim())) return { applies: false, slot: null };
    const match = typeof value === "string" && value.match(/^([01]\d|2[0-3]):([0-5]\d)–([01]\d|2[0-3]):([0-5]\d)$/);
    if (!match || match[0] !== value) return { applies: true, slot: null, reason: "排定時段格式錯誤，未配時" };
    const start = toMin(value.slice(0, 5)), end = toMin(value.slice(6));
    if (start >= end) return { applies: true, slot: null, reason: "排定時段起訖錯誤，未配時" };
    const overlaps = slots.filter((slot) => start < toMin(slot.end) && end > toMin(slot.start));
    const slot = overlaps.length === 1 && start >= toMin(overlaps[0].start) && end <= toMin(overlaps[0].end) ? overlaps[0] : null;
    return { applies: true, slot, reason: slot ? "" : "排定時段跨段或無唯一可用對應，未配時" };
  }
  function taskCourseSlot(t, slots = activeScheduleSlots) {
    const scheduled = taskScheduledSlot(t, slots);
    if (scheduled.applies) return scheduled;
    if (isLifeTask(t) || !isStudyTask(t)) return { applies: false, slot: null };
    const title = String(t.title || "");
    const subjects = new Set(Object.entries(SUBJECT_PATTERNS).filter(([, pattern]) => pattern.test(title)).map(([subject]) => subject));
    for (const subject of Array.isArray(t.relatedSubjects) ? t.relatedSubjects : []) subjects.add(subject);
    const courses = Array.isArray(t.relatedCourses) ? t.relatedCourses : [];
    for (const course of courses) {
      const stat = (state.courseStats || []).find((g) => g.course === course);
      for (const subject of stat?.subjects || (stat?.subject ? [stat.subject] : [])) subjects.add(subject);
    }
    const applies = subjects.size > 0 || courses.length > 0 || (t.relatedLessonIds || []).length > 0;
    if (!applies) return { applies: false, slot: null };
    return { applies: true, ...mapFixedCourseSlot([...subjects], slots) };
  }
  function taskScheduleSlot(t, slots = activeScheduleSlots) {
    const course = taskCourseSlot(t, slots);
    if (course.applies) return course.slot;
    const bestIn = (candidates) => {
      let best = null, bestScore = 0;
      for (const slot of candidates) {
        const score = taskSlotScore(t, slot);
        if (score > bestScore) { best = slot; bestScore = score; }
      }
      return best;
    };
    const lightSlot = slots.find((slot) => slot.name === "輕度運動");
    if (isLifeTask(t) && lightSlot) {
      if (taskSlotScore(t, lightSlot) > 0) return lightSlot;
      const regularSlot = bestIn(C.SCHEDULE);
      return regularSlot ? slots.find((slot) => slot.name === regularSlot.name) || null : null;
    }
    return bestIn(slots);
  }
  function taskViewNow() {
    const now = taipeiNow(), slots = scheduleSlots(now);
    const bedMinute = toMin(C.BED);
    return {
      now, slots,
      view: TaskPolicy.taskView(state.tasks, {
        today: state.today || now.date, weekday: now.wd, nowMin: now.min, slots, bedMinute,
        isStudyTask, isLifeTask, isBlocked: taskBlocked,
      }),
    };
  }
  function taskBlocked(t, tasks = state.tasks) {
    const relation = t?.prerequisiteTaskIds;
    if (relation != null && !Array.isArray(relation)) return true;
    const ids = Array.isArray(relation) ? relation : [];
    if (!ids.length) return t?.blocked === true;
    const byId = new Map(TaskPolicy.uniqueTasks(tasks, state.today || taipeiNow().date).filter((task) => task.id).map((task) => [task.id, task]));
    return ids.some((id) => {
      if (typeof id !== "string" || !id.trim()) return true;
      const prerequisite = byId.get(id);
      return !prerequisite || prerequisite.skipped === true || prerequisite.done !== true || pendingTaskWrites.has(id);
    });
  }
  function taskWriteTarget(t) {
    if (!t?.id) return null;
    return TaskPolicy.uniqueTasks(state.tasks, state.today || taipeiNow().date).find((task) => task.id === t.id) || null;
  }
  function taskCanSetDone(t, done) {
    return done === false || !taskBlocked(t);
  }
  function taskCheckboxDisabled(t, pending) {
    return pending === true || (t.done !== true && !taskCanSetDone(t, true));
  }
  function taskDisplayIsCurrent(t, options) {
    if (taskBlocked(t) || t.skipped === true || t.carryover === true || (t.date && options.today && t.date < options.today)) return false;
    return TaskPolicy.taskIsCurrent({ ...t, blocked: false }, options);
  }
  function compareTaskDisplay(a, b, options) {
    const blockedA = taskBlocked(a), blockedB = taskBlocked(b);
    // Current fixed life (including dinner) is not a study bucket, but stays actionable.
    const currentA = taskDisplayIsCurrent(a, options), currentB = taskDisplayIsCurrent(b, options);
    if (currentA !== currentB) return currentA ? -1 : 1;
    const taskA = { ...a, blocked: blockedA };
    const taskB = { ...b, blocked: blockedB };
    return TaskPolicy.compareTasks(taskA, taskB, options);
  }
  function taskSteps(t) {
    const original = String(t.title || "").trim();
    if (!original) return [];
    const parts = original.split(/\s*[＋+]\s*/u).map((part) => part.trim()).filter(Boolean);
    return parts.length > 1 ? parts : [original];
  }
  let taskDetailReturnFocus = null;
  function syncTaskActivityAccessibility(node) {
    const text = node.dataset.taskText || node.textContent || "";
    node.setAttribute("role", "button");
    node.setAttribute("aria-haspopup", "dialog");
    node.setAttribute("aria-controls", "task-detail-dialog");
    node.setAttribute("aria-label", `${text}；查看完整任務原文與步驟`);
  }
  function openTaskDetails(t, trigger) {
    const title = String(t.title || "").trim(), steps = taskSteps(t);
    $("task-detail-origin").hidden = !title;
    $("task-detail-origin-text").textContent = title;
    $("task-detail-steps-block").hidden = !steps.length;
    $("task-detail-steps").replaceChildren(...steps.map((step) => el("li", {}, step)));
    taskDetailReturnFocus = trigger;
    const dialog = $("task-detail-dialog");
    if (!dialog.open) dialog.showModal();
  }
  function taskDurationMinutes(t) {
    const est = Number(t?.estimatedMinutes);
    if (Number.isFinite(est) && est > 0) return Math.round(est);
    const match = String(t?.title || "").match(/約?\s*(\d+)\s*分(?:鐘)?/);
    return match && Number(match[1]) > 0 ? Number(match[1]) : null;
  }
  function taskStartSubject(t, slot) {
    const direct = taskSubject(t);
    if (direct && (C.SUBJECTS || []).includes(direct)) return direct;
    const slotName = String(slot?.name || "");
    const fromSlot = (C.SUBJECTS || []).find((s) => slotName.includes(s));
    return fromSlot || "其他";
  }
  function taskItem(t, { primaryAction = false, remainingMin = null } = {}) {
    const labels = [];
    labels.push(...taskStages(t));
    if (t.carryover === true) labels.push("補做");
    if (t.recallRoom === true) labels.push("回想室");
    const blocked = taskBlocked(t);
    if (blocked) labels.push("等待前置");
    const source = String(t.source || "");
    if (source && source !== "今日") labels.push(source);
    else if (/推薦/.test(String(t.title || "")) && !labels.includes("推薦")) labels.push("推薦");
    if (isLifeTask(t)) labels.push("生活");
    const badges = primaryAction
      ? labels.filter((l) => ["補做", "等待前置", "回想室"].includes(l)).map((label) => el("span", { class: `tag ${TASK_TAG_STYLES[label] || "tag-neutral"}` }, label))
      : labels.map((label) => el("span", { class: `tag ${TASK_TAG_STYLES[label] || "tag-neutral"}` }, label));
    const subject = isLifeTask(t) ? null : taskSubject(t);
    const suffix = SUBJECT_MARKS[subject] ? el("span", { class: "task-subject-suffix", "data-subject": subject, title: `科目：${subject}` }, subject) : null;
    const taskText = taskSummary(t);
    const schedule = taskViewNow();
    const currentSlot = schedule.slots.find((s) => schedule.now.min >= toMin(s.start) && schedule.now.min < toMin(s.end)) || null;
    const isCurrent = taskDisplayIsCurrent(t, {
      today: state.today || schedule.now.date,
      activeSlot: currentSlot, weekday: schedule.now.wd, nowMin: schedule.now.min,
      slots: schedule.slots, bedMinute: toMin(C.BED), isStudyTask,
      getSlot: (task) => taskScheduleSlot(task, schedule.slots),
    });
    const activityNode = el("span", {
      class: "task-activity", tabindex: "0", title: String(t.title || taskText), "aria-label": taskText, "data-task-text": taskText,
      onclick: (e) => {
        e.preventDefault(); e.stopPropagation(); openTaskDetails(t, e.currentTarget);
      },
      onkeydown: (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault(); e.stopPropagation(); openTaskDetails(t, e.currentTarget);
      },
    }, taskText);
    syncTaskActivityAccessibility(activityNode);
    const dur = primaryAction ? taskDurationMinutes(t) : null;
    const durNode = dur && !/約?\s*\d+\s*分/.test(taskText)
      ? el("span", { class: "task-duration" }, `· 約 ${dur} 分鐘`)
      : null;
    const title = el("span", { class: "task-title" }, activityNode, durNode, badges);
    const hasExplicitTime = typeof t.scheduledTime === "string" && !!t.scheduledTime.trim();
    const courseSlot = taskCourseSlot(t, schedule.slots);
    const timeNote = courseSlot.applies && (hasExplicitTime || !courseSlot.slot)
      ? el("span", { class: "task-time" }, courseSlot.slot ? `${t.scheduledTime} · 排定時段` : courseSlot.reason)
      : (primaryAction && dur && remainingMin !== null && dur > remainingMin
        ? el("span", { class: "task-time" }, `本段剩 ${remainingMin} 分鐘，可先做前段`)
        : null);
    const copy = el("div", { class: "t task-copy" }, title, timeNote);
    const pending = pendingTaskWrites.has(t.id);
    const canStart = primaryAction && !t.done && !t.skipped && !blocked;
    const startSubj = canStart ? taskStartSubject(t, currentSlot) : null;
    const runningThis = canStart && focusApi.activeSubject() === startSubj;
    const startBtn = canStart ? el("button", {
      id: "task-start-btn", type: "button",
      class: runningThis ? "ghost task-start is-running" : "primary task-start",
      disabled: pending || focusApi.isBusy(),
      "aria-label": runningThis ? `結束 ${startSubj} 計時` : `開始 ${taskText} 並計時 ${startSubj}`,
      onclick: () => runningThis ? focusApi.stop() : focusApi.startForSubject(startSubj),
    }, runningThis ? "結束" : "開始") : null;
    const skipBtn = t.skipped ? el("button", { class: "ghost", disabled: pending, onclick: () => skipTask(t, false) }, "恢復")
      : t.done ? null : el("button", { class: primaryAction ? "text-btn task-skip" : "ghost", disabled: pending, onclick: () => skipTask(t, true) }, "跳過");
    const actions = startBtn ? el("div", { class: "task-actions" }, startBtn, skipBtn) : skipBtn;
    return el("li", { class: "item task-item" + (t.done ? " done" : "") + (blocked ? " blocked" : "") + (isCurrent ? " is-current" : "") + (primaryAction ? " task-hero-item" : "") },
      el("button", { class: "chk", role: "checkbox", "aria-checked": String(t.done), "aria-label": t.done ? "取消完成" : blocked ? "等待前置任務完成" : "標記完成", disabled: taskCheckboxDisabled(t, pending), onclick: () => toggleTask(t) }),
      suffix,
      copy,
      actions);
  }
  let recommendationId = null;
  function renderTasks() {
    const schedule = taskViewNow(), slots = schedule.slots;
    const activeSlot = slots.find((slot) => schedule.now.min >= toMin(slot.start) && schedule.now.min < toMin(slot.end)) || null;
    const remainingMin = activeSlot ? Math.max(0, toMin(activeSlot.end) - schedule.now.min) : null;
    const sortOptions = {
      today: state.today || schedule.now.date,
      nowMin: schedule.now.min, weekday: schedule.now.wd, slots, bedMinute: toMin(C.BED),
      activeSlot,
      isStudyTask, isLifeTask, getSlot: (task) => taskScheduleSlot(task, slots),
    };
    const pending = pendingTaskWrites.has(recommendationId) ? taskWriteTarget({ id: recommendationId }) : null;
    const candidates = schedule.view.tasks.filter((task) =>
      task.id && !task.done && !task.skipped && !taskBlocked(task) && isStudyTask(task) && !isLifeTask(task));
    candidates.sort((a, b) => Number(a.carryover) - Number(b.carryover) || compareTaskDisplay(a, b, sortOptions));
    let recommended = pending;
    if (!recommended && candidates.length) {
      const top = candidates[0];
      const topDur = taskDurationMinutes(top);
      const fits = (task) => {
        const d = taskDurationMinutes(task);
        return d !== null && remainingMin !== null && d <= remainingMin;
      };
      if (remainingMin !== null && topDur !== null && topDur > remainingMin) {
        recommended = candidates.find((task) => taskDisplayIsCurrent(task, sortOptions) && fits(task))
          || candidates.find(fits)
          || top;
      } else {
        recommended = top;
      }
    }
    recommendationId = recommended?.id ?? null;

    const note = $("task-policy-note");
    note.hidden = !schedule.view.suppression;
    note.textContent = schedule.view.suppression === "rest" ? "週日可以挑一項複習或補課，其他課程可到「進度」查看。"
      : schedule.view.suppression === "quiet" ? "睡前先休息，明天再繼續。" : "";
    const restLesson = !recommended && schedule.view.suppression === "rest" &&
      schedule.now.min < TaskPolicy.quietStart(slots, toMin(C.BED)) ?
      courseSelectionData().lessons.find((lesson) => !lessonChoiceBlocked(lesson)) : null;
    $("task-count").textContent = recommended ? (recommended.done ? "1/1" : "0/1") : "";
    $("tasks").replaceChildren(recommended ? taskItem(recommended, { primaryAction: true, remainingMin }) : restLesson ? lessonChoiceItem(restLesson)
      : el("li", { class: "empty", role: "status" }, "目前沒有可做的推薦任務"));
    const skipped = $("skipped-wrap");
    if (skipped) {
      skipped.hidden = !schedule.view.skipped.length;
      $("skipped").replaceChildren(...schedule.view.skipped.map((t) => taskItem(t)));
    }
    syncCourseSettingsBadge();
  }

  function achievementData() {
    const lessons = Array.isArray(state.lessons) ? state.lessons : [];
    const hasStats = Array.isArray(state.courseStats);
    const validCount = (g) => Number.isInteger(g.total) && Number.isInteger(g.done) && g.total >= 0 && g.done >= 0 && g.done <= g.total;
    const visible = new Map();
    const keyOf = (l) => l.course || `${l.subject || "未分類"}（未設定課程）`;
    for (const l of lessons) {
      const key = keyOf(l);
      if (!visible.has(key)) visible.set(key, []);
      visible.get(key).push(l);
    }
    const groups = new Map((hasStats ? state.courseStats : []).map((g) => [g.course || g.name, { ...g, complete: validCount(g) }]));
    for (const [name, items] of visible) if (!groups.has(name)) groups.set(name, {
      course: items[0].course || null, name, subject: items[0].subject, complete: false,
    });
    const points = coursePointAllocation(state.tasks);
    for (const course of points.byCourse.keys()) if (!groups.has(course)) groups.set(course, { course, name: course, complete: false });
    const rows = [...groups.entries()].map(([key, g]) => {
      const loaded = visible.get(key) || [];
      // Detail visibility must not change all-course or loaded-only progress.
      // Missing completion dates are not evidence of completion today.
      const items = loaded.filter((l) => l.done === true && l.doneDate === taipeiNow().date)
        .slice().sort((a, b) => (a.order ?? 9999) - (b.order ?? 9999));
      const total = g.complete ? g.total : loaded.length;
      const done = g.complete ? g.done : loaded.filter((l) => l.done === true).length;
      return { ...g, name: g.name || g.course || key, items, total, done, pct: total ? Math.round(done / total * 100) : null, points: points.byCourse.get(g.course || key) || 0 };
    }).sort((a, b) => (a.order ?? 9999) - (b.order ?? 9999) || a.name.localeCompare(b.name));
    const assignedRows = rows.filter((g) => !!g.course);
    const unassignedRows = rows.filter((g) => !g.course);
    const complete = hasStats && rows.every((g) => g.complete);
    const assignedComplete = hasStats && assignedRows.length > 0 && assignedRows.every((g) => g.complete);
    return {
      rows, assignedRows, unassignedRows, points, complete, assignedComplete,
      total: complete ? rows.reduce((n, g) => n + g.total, 0) : lessons.length,
      done: complete ? rows.reduce((n, g) => n + g.done, 0) : lessons.filter((l) => l.done === true).length,
      assignedTotal: assignedComplete ? assignedRows.reduce((n, g) => n + g.total, 0) : lessons.filter((l) => !!l.course).length,
      assignedDone: assignedComplete ? assignedRows.reduce((n, g) => n + g.done, 0) : lessons.filter((l) => !!l.course && l.done === true).length,
      loadedCount: lessons.length,
      loadedDone: lessons.filter((l) => l.done === true).length,
    };
  }
  const rescheduleWeek = (w) => `${w?.week || "未定"} · ${w?.weekStart || "日期未定"}`;
  function rescheduleExpired(p) {
    if (!p || p.expiresAt == null || p.expiresAt === "") return false;
    const raw = Number(p.expiresAt);
    const at = Number.isFinite(raw) && raw > 0 ? raw : Date.parse(String(p.expiresAt));
    return Number.isFinite(at) && at <= Date.now();
  }
  function renderReschedule() {
    const box = $("reschedule-card"); if (!box) return;
    const p = rescheduleProposal;
    box.replaceChildren(); box.hidden = !p || ["applied", "superseded"].includes(p.state);
    if (!p || box.hidden) return;
    const conflict = p.state === "conflict";
    const expired = rescheduleExpired(p);
    box.append(el("div", { class: "reschedule-head" }, el("h3", {}, "進度重排待審"), el("span", { class: "muted" }, p.state === "pending" ? "待核准" : p.state)),
      p.reason ? el("p", { class: "reschedule-note" }, p.reason) : null);
    const list = el("ul", { class: "reschedule-list" });
    for (const item of Array.isArray(p.items) ? p.items : []) {
      list.append(el("li", { class: "reschedule-item" }, el("strong", {}, item.title || item.id),
        el("div", { class: "meta" }, `${rescheduleWeek(item.before)} → ${rescheduleWeek(item.after)}`),
        el("div", { class: "meta" }, [item.estimatedMinutes != null ? `估計 ${item.estimatedMinutes} 分鐘` : null, item.reason || "未提供理由"].filter(Boolean).join("　")),
        item.state === "conflict" ? el("div", { class: "reschedule-conflict", role: "alert" }, `此列衝突：${item.conflictReason || "現況已變更，未覆蓋"}`) :
          item.state === "applied" ? el("div", { class: "meta" }, "此列已套用；不會重送") :
          item.state === "noop" ? el("div", { class: "meta" }, "此列已等於目標；未寫入") : null));
    }
    const weekMinutes = new Map();
    for (const item of (Array.isArray(p.items) ? p.items : [])) {
      if (item.estimatedMinutes == null) continue;
      const minutes = Number(item.estimatedMinutes);
      const week = item.after?.week || item.after?.weekStart;
      if (Number.isFinite(minutes) && week) weekMinutes.set(week, (weekMinutes.get(week) || 0) + minutes);
    }
    const estimate = weekMinutes.size ? `本提案移入週分鐘估算：${[...weekMinutes].map(([w, m]) => `${w} ${m} 分鐘`).join("、")}。` : "";
    box.append(list, el("p", { class: "reschedule-note" }, `${estimate}未知分鐘未當零；核准前會重讀比對（Notion 不支援原子條件更新）。`));
    if (conflict) box.append(el("p", { class: "reschedule-conflict", role: "alert" }, "排程已有衝突，已停止核准；請重新載入最新提案。"));
    else if (p.state === "applying") box.append(el("p", { class: "reschedule-note" }, "套用結果未知，已停止自動重送，需核對。"));
    else if (expired) box.append(el("p", { class: "reschedule-conflict", role: "alert" }, "提案已過期，禁止核准；請重新載入最新提案。"));
    else {
      const n = Array.isArray(p.items) ? p.items.length : 0;
      const b = el("button", { class: "ghost reschedule-approve", type: "button", disabled: rescheduleApproving || p.state !== "pending" || expired,
        onclick: () => approveReschedule() }, rescheduleApproving ? "核准中…" : `核准這 ${n} 堂週次調整`);
      box.append(b);
    }
    syncCourseSettingsBadge();
  }
  const rescheduleValue = (payload) => payload && Object.prototype.hasOwnProperty.call(payload, "proposal") ? payload.proposal : payload;
  async function loadReschedule() {
    try { rescheduleProposal = rescheduleValue(await api("/api/reschedule")); renderReschedule(); }
    catch (e) { rescheduleProposal = null; renderReschedule(); }
  }
  async function approveReschedule() {
    const p = rescheduleProposal;
    if (!p || p.state !== "pending" || rescheduleApproving || rescheduleExpired(p)) return;
    rescheduleApproving = true; renderReschedule();
    try {
      rescheduleProposal = rescheduleValue(await api(`/api/reschedule/${p.id}/approve`, { approve: true }));
      renderReschedule(); toast("週次調整已送出");
    } catch (e) {
      if (e.status === 409) {
        try { rescheduleProposal = rescheduleValue(await api("/api/reschedule")); renderReschedule(); toast("提案已變更，已重新讀取"); }
        catch (readError) { rescheduleProposal = null; renderReschedule(); showError(readError); }
      } else showError(e);
    } finally { rescheduleApproving = false; renderReschedule(); }
  }

  function lessonChoiceBlocked(lesson) {
    const linked = TaskPolicy.uniqueTasks(state.tasks, state.today).filter((task) =>
      (task.relatedLessonIds || []).includes(lesson.id));
    return lesson.blocked === true || lesson.skipped === true || linked.some((task) =>
      task.skipped === true || pendingTaskWrites.has(task.id) || (task.done !== true && taskBlocked(task)));
  }
  function courseSelectionData() {
    const today = taipeiNow().date;
    const tasks = TaskPolicy.studyQueue(state.tasks, { today, isStudyTask, isLifeTask, isBlocked: taskBlocked });
    const seen = new Set();
    const loaded = (state.lessons || []).filter((lesson) => lesson.id && !seen.has(lesson.id) && seen.add(lesson.id));
    const scoped = loaded.filter((lesson) => lesson.weekStart && lesson.weekStart <= today);
    const monday = new Date(`${today}T00:00:00Z`);
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    const weekStart = monday.toISOString().slice(0, 10);
    const lessons = scoped.filter((lesson) => lesson.done !== true && lesson.skipped !== true)
      .slice().sort((a, b) => Number(lessonChoiceBlocked(a)) - Number(lessonChoiceBlocked(b))
        || String(a.weekStart).localeCompare(String(b.weekStart)) || (a.order ?? 9999) - (b.order ?? 9999))
      .map((lesson) => ({ ...lesson, carryover: lesson.weekStart < weekStart }));
    const scopedTasks = TaskPolicy.uniqueTasks(state.tasks, today).filter((task) =>
      isStudyTask(task) && !isLifeTask(task) && !TaskPolicy.isDailyRequired(task)
      && (task.date === today || (task.makeup === true && task.date && task.date < today)));
    const unknown = loaded.some((lesson) => lesson.done !== true && !lesson.weekStart);
    const skipped = scoped.some((lesson) => lesson.skipped === true) || scopedTasks.some((task) => task.skipped === true);
    const evidence = scoped.length > 0 || scopedTasks.length > 0;
    const status = !xpVerified || state.today !== today ? "資料未驗證，請重新載入確認現階段任務"
      : pendingTaskWrites.size || pendingLessonWrites.size ? "任務儲存確認中，尚未確認現階段完成狀態"
      : unknown ? "部分課次日期未提供，暫無可確認的現階段課程"
      : skipped ? "現階段有已略過任務，尚未全部完成"
      : evidence && !tasks.length && !lessons.length ? "已完成現階段任務"
      : "目前沒有已載入的現階段課程";
    return { tasks, lessons, status };
  }
  function lessonChoiceItem(lesson) {
    const blocked = lessonChoiceBlocked(lesson);
    return el("li", { class: "item lesson" },
      el("div", { class: "t" }, lesson.title,
        el("div", { class: "meta" }, `${lesson.carryover ? "補做優先" : "現階段課程"} · ${lesson.weekStart}${blocked ? " · 等待前置或已略過關聯任務" : ""}`)),
      el("button", { class: "ghost", type: "button", disabled: blocked || pendingLessonWrites.has(lesson.id),
        "aria-label": `標記課次完成：${lesson.title}`, onclick: () => toggleLesson(lesson) }, pendingLessonWrites.has(lesson.id) ? "儲存中…" : "標記完成"));
  }
  function syncCourseSettingsBadge() {
    const dot = $("course-settings-dot");
    if (!dot) return;
    const hasPendingReschedule = !!(rescheduleProposal && !["applied", "superseded"].includes(rescheduleProposal.state));
    const hasUnassigned = (state.lessons || []).some((l) => !l.course) || (state.courseStats || []).some((g) => !g.course);
    const hasSkipped = !$("skipped-wrap")?.hidden;
    dot.hidden = !(hasPendingReschedule || hasUnassigned || hasSkipped);
  }

  let courseSelectionOpen = false;
  function renderCourseSelection() {
    const courses = courseSelectionData();
    const content = el("div", { id: "course-selection-content" });
    content.hidden = !courseSelectionOpen;
    const button = el("button", { id: "course-selection-toggle", type: "button", class: "ghost course-selection-button",
      "aria-expanded": String(courseSelectionOpen), "aria-controls": "course-selection-content", onclick: () => {
        courseSelectionOpen = !courseSelectionOpen;
        content.hidden = !courseSelectionOpen;
        button.setAttribute("aria-expanded", String(courseSelectionOpen));
      } }, "選擇課程去完成");
    const settingsBtn = el("button", { id: "open-course-settings", type: "button", class: "ghost course-settings-button",
      "aria-haspopup": "dialog", "aria-controls": "course-settings-dialog", onclick: () => {
        const dialog = $("course-settings-dialog");
        if (dialog && !dialog.open) dialog.showModal();
      } }, "課程設定", el("i", { id: "course-settings-dot", class: "draft-dot", hidden: true, "aria-hidden": "true" }));
    const bar = el("div", { class: "course-footer-actions" }, button, settingsBtn);
    const box = el("div", { class: "course-selection" }, bar, content);
    if (courses.tasks.length) content.append(el("h3", {}, "課程任務"), el("ul", { class: "list" }, courses.tasks.map((t) => taskItem(t))));
    if (courses.lessons.length) content.append(el("h3", {}, "課次"), el("ul", { class: "list" }, courses.lessons.map(lessonChoiceItem)));
    if (!courses.tasks.length && !courses.lessons.length) content.append(el("p", { class: "progress-status", role: "status" }, courses.status));
    return box;
  }

  function renderLessons() {
    const focused = document.activeElement;
    const restoreFocus = focused?.closest?.("#achievement-summary")
      ? focused.id || (focused.closest(".course-selection") ? "course-selection-toggle" : null) : null;
    const data = achievementData();
    const verified = xpVerified && state.today === taipeiNow().date;
    const assignedPct = data.assignedComplete && data.assignedTotal ? Math.round(data.assignedDone / data.assignedTotal * 100) : null;
    const countNode = $("lesson-count");
    if (countNode) {
      if (data.assignedComplete && data.assignedTotal) {
        countNode.textContent = `已完成 ${data.assignedDone} / ${data.assignedTotal} 堂 · ${assignedPct}%`;
      } else {
        const doneCount = data.assignedRows.length ? data.assignedDone : data.done;
        countNode.textContent = doneCount > 0 ? `已完成 ${doneCount} 堂` : "";
      }
    }
    const trackNode = $("progress-track");
    if (trackNode) {
      trackNode.hidden = assignedPct === null;
      trackNode.replaceChildren(...(assignedPct !== null
        ? [el("div", { class: "prog-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(assignedPct), "aria-label": "總課程進度" },
            el("i", { style: `width:${assignedPct}%` }))]
        : []));
    }
    const statusText = DEMO ? "示範資料"
      : !verified ? "資料未驗證，請重新載入"
      : (pendingTaskWrites.size || pendingLessonWrites.size) ? "儲存確認中…"
      : "";
    const summaryItems = [renderCourseSelection()];
    if (statusText) summaryItems.push(el("p", { class: "progress-status", role: "status" }, statusText));
    $("achievement-summary").replaceChildren(...summaryItems);

    const rows = [];
    for (const g of data.assignedRows) {
      const progress = g.complete
        ? `${g.done}/${g.total} 堂 · ${g.pct === null ? "—" : g.pct + "%"}`
        : `已完成 ${g.done} 堂`;
      const subjects = Array.isArray(g.subjects) && g.subjects.length ? g.subjects : g.subject ? [g.subject] : [];
      const subjectLabel = subjects.length ? [...new Set(subjects)].join("／") : "";
      rows.push(el("li", { class: "lv-head" },
        el("div", { class: "lv-top" },
          el("span", { class: "lv-title" }, el("span", { class: "lv-name" }, g.name), subjectLabel ? el("span", { class: "lv-tag" }, subjectLabel) : null),
          el("span", { class: "lv-stat" }, progress)),
        g.complete && g.pct !== null ? el("div", { class: "lv-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(g.pct), "aria-label": `${g.name}課程完成度` }, el("i", { style: `width:${g.pct}%` })) : null));
      if (g.unscheduled > 0) rows.push(el("li", { class: "lv-upcoming" }, `${g.unscheduled} 堂尚未排週次`));
      if (g.nextUpcoming) rows.push(el("li", { class: "lv-upcoming" }, `下一堂：${g.nextUpcoming.weekStart} · ${g.nextUpcoming.title}`));
      for (const l of g.items) rows.push(el("li", { class: "item lesson" + (l.done ? " done" : "") },
        el("button", { class: "chk", role: "checkbox", "aria-checked": String(l.done), "aria-label": l.done ? "取消完成" : "標記完成", disabled: pendingLessonWrites.has(l.id), onclick: () => toggleLesson(l) }),
        el("div", { class: "t" }, l.title, el("div", { class: "meta" }, [l.subject, l.minutes ? `${l.minutes} 分` : null, l.due ? "該複習" : null].filter(Boolean).join("　")))));
    }
    $("lessons").replaceChildren(...(rows.length ? rows : [el("li", { class: "empty" }, "尚無已設定課程，可到「課程設定」查看已載入項目")]));

    // Populate Course Settings dialog with loaded stats, exam-date source, and unassigned courses.
    const metaBox = $("course-settings-meta");
    if (metaBox) {
      const exam = examCalendar();
      const lines = [];
      if (exam) lines.push(el("p", { class: "settings-line" }, `筆試日期基準：${exam.date}（考試週 ${exam.examWeekStart} 起）`));
      lines.push(el("p", { class: "settings-line" }, `本次已載入課次明細：${data.loadedCount} 堂（其中已完成 ${data.loadedDone} 堂；「已載入」不等於總堂數）。`));
      if (!data.assignedComplete) lines.push(el("p", { class: "settings-line" }, "尚未取得完整全課統計，首頁僅顯示已確認的實際完成堂數。"));
      metaBox.replaceChildren(...lines);
    }
    const unassignedWrap = $("unassigned-wrap");
    const unassignedList = $("unassigned-lessons");
    if (unassignedWrap && unassignedList) {
      const uRows = [];
      for (const g of data.unassignedRows) {
        uRows.push(el("li", { class: "lv-head" },
          el("div", { class: "lv-top" },
            el("span", { class: "lv-name" }, g.name),
            el("span", { class: "lv-stat" }, `已載入 ${g.done}/${g.total} 堂`))));
      }
      unassignedWrap.hidden = !uRows.length;
      unassignedList.replaceChildren(...uRows);
    }
    syncCourseSettingsBadge();
    if (restoreFocus) $(restoreFocus)?.focus();
  }

  function renderAll() {
    { const dt = state.today || taipeiNow().date, wd = String(taipeiNow().wd || ""), w1 = ({Mon:"一",Tue:"二",Wed:"三",Thu:"四",Fri:"五",Sat:"六",Sun:"日"})[wd.slice(0, 3)] || wd.replace("星期", "").replace("週", "").slice(0, 1); $("date").replaceChildren(Object.assign(document.createElement("span"), { className: "dl", textContent: `${dt}　${wd}` }), Object.assign(document.createElement("span"), { className: "ds", textContent: `${dt.slice(5).replace("-", "/")} 週${w1}` })); }
    renderCountdown(); renderNow(); renderTasks(); renderReschedule(); renderLessons();
  }

  // ---------- actions (optimistic) ----------
  async function guarded(fn, okMsg, reloadOnError = true) {
    try { await fn(); if (okMsg) toast(okMsg); }
    catch (e) { showError(e); if (reloadOnError) await load(true); }
  }
  const connectionErrors = {
    NO_API: "尚未設定後端位址。",
    NO_KEY: "請輸入 APP_KEY 以連線。",
    BAD_KEY: "APP_KEY 錯誤，請重新輸入。",
  };
  function openConnection(message = "") {
    const dialog = $("connection-dialog");
    if (!dialog || dialog.open) return;
    $("connection-url").value = apiBase();
    $("connection-key").value = "";
    $("connection-error").textContent = message;
    dialog.showModal();
  }
  function showError(e, open = true) {
    const m = e.message;
    if (Object.hasOwn(connectionErrors, m)) {
      banner(connectionErrors[m]);
      $("banner").append(" ", el("button", {
        type: "button", class: "ghost connection-retry", onclick: () => openConnection(),
      }, "設定連線"));
      if (open) openConnection(m === "BAD_KEY" ? connectionErrors[m] : "");
      return;
    }
    toast(m.length > 60 ? "失敗，請重試" : m); banner(m);
  }
  function banner(msg) { const b = $("banner"); b.textContent = msg; b.hidden = !msg; }

  function initConnectionForm() {
    const dialog = $("connection-dialog");
    // An older cached HTML shell may load this script before its service worker updates.
    if (!dialog) return;
    const form = $("connection-form");
    const url = $("connection-url");
    const key = $("connection-key");
    const status = $("connection-error");
    const submit = $("connection-submit");
    let attempt;

    $("reset-key").onclick = (event) => { event.preventDefault(); openConnection(); };
    $("connection-cancel").onclick = () => dialog.close();
    dialog.addEventListener("close", () => {
      attempt?.abort();
      key.value = "";
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (attempt) return;
      if (DEMO) {
        status.textContent = "請離開示範模式後再設定正式連線。";
        return;
      }
      const target = new URL(url.value);
      if (!["https:", "http:"].includes(target.protocol) || target.username || target.password || target.search || target.hash) {
        status.textContent = "請輸入不含帳密、查詢參數或片段的 Worker 網址。";
        url.focus();
        return;
      }
      const candidateKey = key.value.trim();
      if (!candidateKey) {
        status.textContent = connectionErrors.NO_KEY;
        key.focus();
        return;
      }
      const base = target.href.replace(/\/+$/, "");
      attempt = new AbortController();
      const signal = attempt.signal;
      submit.disabled = true;
      status.textContent = "正在連線…";
      try {
        await readDashboardState({ base, key: candidateKey, signal });
        if (!dialog.open || signal.aborted) return;
        localStorage.setItem("apiBase", base);
        localStorage.setItem("appKey", candidateKey);
        // The one-time URL override must not replace the newly verified address.
        const page = new URL(location.href);
        page.searchParams.delete("api");
        location.replace(page.href);
      } catch (e) {
        if (!signal.aborted) {
          status.textContent = e.message === "BAD_KEY" ? connectionErrors.BAD_KEY : "無法連線，請確認 Worker 網址或網路後再試。";
          if (e.message === "BAD_KEY") key.select();
        }
      } finally {
        attempt = null;
        submit.disabled = false;
      }
    });
  }
  const toggleTask = (t) => {
    t = taskWriteTarget(t);
    if (!t || pendingTaskWrites.has(t.id)) return;
    const id = t.id;
    const previous = t.done === true, next = !previous;
    if (!taskCanSetDone(t, next)) { toast("前置任務尚未完成或已略過，請先處理前置任務"); return; }
    pendingTaskWrites.add(id);
    return guarded(async () => {
      t.done = next;
      try {
        renderAll();
        await api(`/api/task/${id}`, { done: next });
        const current = taskWriteTarget({ id });
        if (current) current.done = next;
        if (typeof loadReschedule === "function") await loadReschedule();
      } catch (e) {
        const current = taskWriteTarget({ id });
        if (current) current.done = previous;
        throw e;
      } finally { pendingTaskWrites.delete(id); renderAll(); }
    }, null, false);
  };
  const skipTask = (t, v) => {
    t = taskWriteTarget(t);
    if (!t || pendingTaskWrites.has(t.id)) return;
    const id = t.id;
    const previous = t.skipped === true;
    pendingTaskWrites.add(id);
    return guarded(async () => {
      t.skipped = v;
      try {
        renderAll();
        await api(`/api/task/${id}`, { skip: v });
        const current = taskWriteTarget({ id });
        if (current) current.skipped = v;
      } catch (e) {
        const current = taskWriteTarget({ id });
        if (current) current.skipped = previous;
        throw e;
      } finally { pendingTaskWrites.delete(id); renderAll(); }
    }, null, false);
  };
  const toggleLesson = (selected) => {
    const l = (state.lessons || []).find((lesson) => lesson.id === selected.id);
    if (!l || pendingLessonWrites.has(l.id) || (l.done !== true && lessonChoiceBlocked(l))) return;
    const next = l.done !== true;
    pendingLessonWrites.add(l.id);
    return guarded(async () => {
      try {
        renderAll();
        const saved = await api(`/api/lesson/${l.id}`, { done: next });
        if (!saved || saved.id !== l.id || saved.done !== next) throw new Error("課次儲存回應不完整，請重新載入確認");
        const current = (state.lessons || []).find((lesson) => lesson.id === l.id);
        if (current) {
          const changed = current.done !== next;
          const groupName = current.course || `${current.subject || "未分類"}（未設定課程）`;
          const group = (state.courseStats || []).find((g) => g.course === current.course && (current.course || g.name === groupName));
          if (changed && group) group.done = Math.max(0, Math.min(group.total, group.done + (next ? 1 : -1)));
          Object.assign(current, saved);
        }
        await loadReschedule();
      } finally { pendingLessonWrites.delete(l.id); renderAll(); }
    });
  };
  const reviewLesson = (l) => guarded(async () => { l.reviews++; renderAll(); await api(`/api/lesson/${l.id}`, { review: true }); }, "已記錄複習");

  async function readDashboardState(connection) {
    const incoming = await api("/api/state", undefined, connection);
    if (!incoming || !Array.isArray(incoming.tasks) || typeof incoming.today !== "string" || !incoming.today)
      throw new Error("儀表板狀態資料不完整");
    return incoming;
  }

  async function load(silent) {
    try {
      const incoming = await readDashboardState();
      state = incoming;
      xpVerified = !DEMO;
      // Explicit read-only verification marker for opt-in V2. A silent background
      // refresh failure must not make cached same-day task data look current.
      $("tasks").dataset.stateVerified = "true";
      banner(""); renderAll();
      await loadReschedule();
    } catch (e) {
      xpVerified = false;
      $("tasks").dataset.stateVerified = "false";
      if (!silent || Object.hasOwn(connectionErrors, e.message)) showError(e, !silent);
      renderAll();
    }
  }

  // ---------- init ----------
  function init() {
    $("n-subject").append(...C.SUBJECTS.map((s) => el("option", { value: s }, s)));
    $("mode").textContent = DEMO ? "示範模式" : "";
    const taskDetailDialog = $("task-detail-dialog");
    $("task-detail-close").onclick = () => taskDetailDialog.close();
    taskDetailDialog.addEventListener("click", (e) => { if (e.target === taskDetailDialog) taskDetailDialog.close(); });
    taskDetailDialog.addEventListener("close", () => {
      const trigger = taskDetailReturnFocus; taskDetailReturnFocus = null;
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    });
    renderCountdown();
    const noteDialog = $("note-dialog");
    const openNote = () => { if (noteDialog && !noteDialog.open) { noteDialog.showModal(); $("n-points")?.focus(); } };
    if ($("open-note-btn")) $("open-note-btn").onclick = openNote;
    if ($("tab-note-btn")) $("tab-note-btn").onclick = openNote;
    if ($("note-close")) $("note-close").onclick = () => noteDialog?.close();
    noteDialog?.addEventListener("click", (e) => { if (e.target === noteDialog) noteDialog.close(); });
    const settingsDialog = $("course-settings-dialog");
    if ($("course-settings-close")) $("course-settings-close").onclick = () => settingsDialog?.close();
    settingsDialog?.addEventListener("click", (e) => { if (e.target === settingsDialog) settingsDialog.close(); });
    
    ankiBadge();
    $("anki-link").addEventListener("click", (e) => {
      e.preventDefault();
      const ua = navigator.userAgent || "";
      const web = "https://ankiweb.net/decks";
      if (/iPhone|iPad|iPod/i.test(ua)) { location.href = "anki://"; }
      else if (/Android/i.test(ua)) { location.href = "intent://#Intent;package=com.ichi2.anki;S.browser_fallback_url=" + encodeURIComponent(web) + ";end"; }
      else {
        ankiCall("guiDeckBrowser").catch(() => {
          const onHide = () => {};
          window.addEventListener("blur", onHide, { once: true });
          location.href = "anki://";
          setTimeout(() => window.removeEventListener("blur", onHide), 2500);
        });
      }
    });
    $("hevy-link").addEventListener("click", (e) => {
      const ua = navigator.userAgent || "", web = "https://hevy.com/";
      if (/iPhone|iPad|iPod/i.test(ua)) {
        e.currentTarget.href = "https://hevy.go.link/home?adj_t=20au7x2d&adj_deep_link=com.hevy%3A%2F%2Fhome&adj_redirect_macos=https%3A%2F%2Fapps.apple.com%2Fapp%2Fid1458862350";
        e.currentTarget.target = "_self";
      } else if (/Android/i.test(ua)) { e.preventDefault(); location.href = "intent://#Intent;scheme=hevy;package=com.hevy;S.browser_fallback_url=" + encodeURIComponent(web) + ";end"; }
    });
    initConnectionForm();
    // ---------- note draft ----------
    const nd = (() => { try { return JSON.parse(localStorage.getItem("sd-note-draft") || "null") || {}; } catch (e) { return {}; } })();
    // pages: [{v, imgs:[dataurl]}]; cur = photos for the page currently in the input; sel = chosen page index or -1
    (() => { // migrate old flat items
      if (nd.pages) return; nd.pages = []; nd.cur = [];
      (nd.items || []).forEach((it) => { if (it.t === "text") nd.pages.push({ v: it.v, imgs: [] }); else if (nd.pages.length) nd.pages[nd.pages.length - 1].imgs.push(it.d); else nd.cur.push(it.d); });
      delete nd.items;
    })();
    nd.cur = nd.cur || [];
    const syncNoteDraftDot = () => {
      const dot = $("note-draft-dot");
      if (dot) dot.hidden = !(nd.pages.length || nd.cur.length || $("n-title").value.trim() || $("n-points").value.trim());
    };
    const ndSave = () => { syncNoteDraftDot(); try { localStorage.setItem("sd-note-draft", JSON.stringify({ title: $("n-title").value, subject: $("n-subject").value, pages: nd.pages, cur: nd.cur })); } catch (e) { toast("草稿太大，請減少照片"); } };
    const fit = (t) => { t.style.height = "auto"; t.style.height = t.scrollHeight + "px"; };
    function ndRender() {
      const thumbs = (imgs) => imgs.length ? el("div", { class: "n-th" }, ...imgs.map((d) => el("span", { class: "n-ti" }, el("img", { src: d, alt: "" })))) : "";
      const lis = nd.pages.map((pg, i) => el("li", { class: "n-it" },
        el("div", { class: "n-pn" }, `第 ${i + 1} 頁`),
        el("textarea", { rows: "1", onclick: (ev) => ev.stopPropagation(), oninput: (ev) => { pg.v = ev.target.value; fit(ev.target); ndSave(); } }),
        thumbs(pg.imgs)));
      if (nd.cur.length) lis.push(el("li", { class: "n-it cur" }, el("div", { class: "n-pn" }, `目前草稿照片`), thumbs(nd.cur)));
      $("n-draft").replaceChildren(...lis);
      document.querySelectorAll("#n-draft textarea").forEach((t, k) => { t.value = nd.pages[k].v; fit(t); });
      $("n-photo").textContent = "照片";
    }
    if (nd.title) $("n-title").value = nd.title; if (nd.subject) $("n-subject").value = nd.subject;
    ["n-title", "n-subject"].forEach((id) => $(id).addEventListener("input", ndSave));
    ndRender(); syncNoteDraftDot();
    const grow = () => { const t = $("n-points"); t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, Math.round(innerHeight * 0.6)) + "px"; };
    const ndCommitCurrentPage = () => { const v = $("n-points").value.trim(); if (!v && !nd.cur.length) return false; nd.pages.push({ v, imgs: nd.cur }); nd.cur = []; $("n-points").value = ""; grow(); ndSave(); ndRender(); return true; };
    $("n-points").addEventListener("input", () => { grow(); syncNoteDraftDot(); });
    $("n-photo").onclick = () => $("n-file").click();
    const shrink = (file) => new Promise((res, rej) => {
      const img = new Image(), u = URL.createObjectURL(file);
      img.onload = () => { const k = Math.min(1, 1280 / Math.max(img.width, img.height)), c = document.createElement("canvas"); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k); c.getContext("2d").drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(u); res(c.toDataURL("image/jpeg", 0.72)); };
      img.onerror = () => rej(new Error("無法讀取圖片")); img.src = u;
    });
    $("n-file").onchange = async (e) => {
      const target = nd.cur;
      for (const f of [...e.target.files]) { try { target.push(await shrink(f)); } catch (er) { toast(er.message); } }
      e.target.value = ""; ndSave(); ndRender();
    };
    $("n-clear").onclick = () => { if (!nd.pages.length && !nd.cur.length && !$("n-title").value && !$("n-points").value) return; if (!confirm("確定清除目前尚未送出的筆記草稿？已送出的筆記不會受影響。")) return; nd.pages = []; nd.cur = []; $("n-title").value = ""; $("n-points").value = ""; grow(); ndSave(); ndRender(); };
    $("save-note").onclick = () => guarded(async () => {
      ndCommitCurrentPage();
      if (!nd.pages.length) return toast("請先輸入內容或照片");
      const texts = nd.pages.map((x) => x.v).filter(Boolean);
      const pages = nd.pages.map((p, i) => ({ photos: p.imgs.map((d, k) => ({ name: `note-${Date.now()}-${i}-${k}.jpg`, type: "image/jpeg", data: d.split(",")[1] })) }));
      const total = pages.reduce((n, p) => n + p.photos.length, 0);
      if (total > 8) return toast("照片最多 8 張");
      const title = $("n-title").value.trim() || (texts[0] || "照片筆記").split("\n")[0].slice(0, 30);
      await api("/api/note", { title, subject: $("n-subject").value, points: texts.join("\n"), pages });
      nd.pages = []; nd.cur = []; $("n-title").value = ""; ndSave(); ndRender();
      if (noteDialog?.open) noteDialog.close();
    }, "筆記已送出");

    // ---------- focus timer ----------
    const fc = { st: null, off: 0, busy: false, pickerOpen: false, anchor: null };
    const fmtHMS = (s) => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };
    const fmtHM = (s) => `${Math.floor(s / 3600)}時${String(Math.floor(s / 60) % 60).padStart(2, "0")}分`;
    const fmtFull = (s) => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 86400)}天 ${Math.floor(s / 3600) % 24}時 ${Math.floor(s / 60) % 60}分 ${s % 60}秒`; };

    let fcVisualSubject = null;
    let lastRenderedFocusSubject = null;
    function fcUpdateVisual(subject) {
      const label = subject || "";
      if (label === fcVisualSubject) return;
      fcVisualSubject = label;
      $("fc-heading").textContent = label || "今日專注";
    }
    const segSec = () => { const a = fc.st?.active; if (!a) return 0; const st0 = fc.anchor && fc.anchor.id === a.id && a.acc < 5 ? fc.anchor.start : a.start; return Math.max(0, a.acc + (a.status === "進行中" && st0 ? (Date.now() + fc.off - st0) / 1000 : 0)); };
    const totalSec = () => (fc.st?.todayDoneSec || 0) + segSec();
    function fcRender() {
      const a = fc.st?.active, running = a?.status === "進行中";
      const selected = a?.subject;
      const activeSubj = a ? (selected || "其他") : null;
      fcUpdateVisual(selected);
      const choosing = !!fc.pickerOpen && !a;
      const main = $("fc-main"), picker = $("fc-subj");
      picker.hidden = !choosing;
      main.dataset.state = a ? "active" : choosing ? "choosing" : "idle";
      main.setAttribute("aria-expanded", String(choosing));
      main.setAttribute("aria-busy", String(fc.busy));
      $("focus").classList.toggle("is-choosing", choosing);
      const t = a ? segSec() : totalSec();
      $("focus").classList.toggle("is-running", !!running);
      $("fc-time").textContent = fmtHMS(t);
      const hint = $("fc-hint");
      if (hint) hint.textContent = a ? "計時中 · 點此結束" : choosing ? "選擇科目開始" : "點此自選科目";
      document.querySelectorAll("#fc-subj button").forEach((b) => {
        const k = b.dataset.s;
        b.hidden = !choosing;
        b.setAttribute("aria-pressed", "false");
        b.title = `${k}，開始新的計時段`;
        b.setAttribute("aria-label", `${k}，開始新的計時段`);
      });
      main.setAttribute("aria-label", a ? `${selected || "專注"}；本段時間 ${fmtHMS(t)}；點擊結束計時` : choosing ? `今日總時間 ${fmtHMS(t)}；請選擇科目開始計時` : `專注；今日總時間 ${fmtHMS(t)}；點擊選擇科目`);
      document.title = running ? `${fmtHMS(t)} 專注 ${a.subject || "其他"}` : "清大後醫";
      const focusKey = `${activeSubj || ""}|${fc.busy ? 1 : 0}`;
      if (focusKey !== lastRenderedFocusSubject) {
        lastRenderedFocusSubject = focusKey;
        if (state.today) renderTasks();
      }
    }
    focusApi = {
      activeSubject: () => fc.st?.active ? (fc.st.active.subject || "其他") : null,
      isBusy: () => fc.busy,
      startForSubject: (subject) => {
        const target = (C.SUBJECTS || []).includes(subject) ? subject : "其他";
        fcAct({ action: fc.st?.active ? "switch" : "start", subject: target });
      },
      stop: () => { if (fc.st?.active) fcAct({ action: "stop" }); },
    };
    async function fcLoad() {
      if (fc.busy) return;
      try {
        const d = await api("/api/focus");
        const pn = fc.pin;
        if (pn && Date.now() < pn.until && ((d.active ? d.active.id : null) !== pn.id || (d.active ? d.active.status : null) !== pn.status)) return;
        fc.st = d; fc.off = d.now - Date.now(); fcRender(); fcSyncYpt();
      } catch (e) { /* offline or not deployed */ }
    }
    async function fcAct(body) {
      if (fc.busy) return;
      fc.busy = true;
      const clickAt = Date.now() + fc.off;
      const previousState = fc.st, previousAnchor = fc.anchor, previousPicker = fc.pickerOpen;
      const previousActive = fc.st?.active, previousSec = previousActive ? Math.round(segSec()) : 0;
      const base = fc.st || { todayDoneSec: 0, sessions: [], history: [], days: [], active: null };
      if (body.action === "start" || body.action === "switch") {
        const closed = previousActive ? [{ ...previousActive, acc: previousSec, end: clickAt, status: "完成" }] : [];
        fc.st = { ...base, todayDoneSec: (base.todayDoneSec || 0) + previousSec, sessions: [...(base.sessions || []), ...closed], active: { id: "local", subject: body.subject, acc: 0, start: clickAt, status: "進行中", date: base.today || taipeiNow().date }, now: clickAt };
        fc.anchor = { id: "local", start: clickAt };
        fc.pickerOpen = false;
      } else if (body.action === "stop") {
        const closed = previousActive ? [{ ...previousActive, acc: previousSec, end: clickAt, status: "完成" }] : [];
        fc.st = { ...base, todayDoneSec: (base.todayDoneSec || 0) + previousSec, sessions: [...(base.sessions || []), ...closed], active: null, now: clickAt };
        fc.anchor = null;
        fc.pickerOpen = false;
      }
      fcRender();
      try {
        const d = await api("/api/focus", body);
        if (body.action === "switch" || body.action === "start") fc.anchor = d.active ? { id: d.active.id, start: clickAt } : null;
        else if (body.action === "stop") fc.anchor = null;
        fc.st = d; fc.off = d.now - Date.now(); fc.pin = { id: d.active ? d.active.id : null, status: d.active ? d.active.status : null, until: Date.now() + 40000 };
        fcRender();
        if (body.action === "stop") { toast("已記錄這一段"); fcSyncYpt(); }
        return d;
      } catch (e) {
        fc.st = previousState; fc.anchor = previousAnchor; fc.pickerOpen = body.action === "start" ? true : previousPicker;
        fcRender(); setTimeout(fcLoad, 300); toast("無法連線：" + (e.message || ""));
      } finally { fc.busy = false; fcRender(); }
    }
    $("fc-main").onclick = () => {
      if (fc.busy) return;
      if (fc.st?.active) { fcAct({ action: "stop" }); return; }
      fc.pickerOpen = !fc.pickerOpen; fcRender();
      if (fc.pickerOpen) requestAnimationFrame(() => $("fc-subj").querySelector("button:not([hidden])")?.focus({ preventScroll: true }));
    };
    $("fc-subj").onclick = (e) => {
      const b = e.target.closest("button[data-s]");
      if (!b || fc.busy || fc.st?.active) return;
      fc.pickerOpen = false; $("fc-main").focus({ preventScroll: true });
      fcAct({ action: "start", subject: b.dataset.s });
    };
    $("fc-subj").addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      fc.pickerOpen = false; fcRender(); $("fc-main").focus({ preventScroll: true });
    });
    async function fcSyncYpt(force) {
      const t = fc.st?.todayDoneSec || 0; if (fc.st?.active || (!t && !force)) return;
      const h = Math.floor(t / 3600), m = Math.round((t % 3600) / 60);
      if (state.record && state.record.hours === h && state.record.minutes === m) return;
      try { state.record = await api("/api/record", { hours: h, minutes: m }); } catch (e) {}
    }
    function fcHistory() {
      const st = fc.st || { days: [], history: [] };
      const hm = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(11, 16);
      const body = $("fc-body"); body.replaceChildren();
      const subs = ["英文", "化學", "生物", "物理", "生化"];
      const nowT = hm(Date.now());
      const tI = el("input", { type: "time", value: nowT });
      const mI = el("input", { type: "number", inputmode: "numeric", min: "1", max: "1440", placeholder: "分鐘" });
      const sI = el("select", {}, ...subs.map((x) => el("option", { value: x }, x)));
      const per = (v) => { if (!v) return "今日"; const [h, m] = v.split(":").map(Number); const p = h < 5 ? "凌晨" : h < 12 ? "上午" : h < 13 ? "中午" : h < 18 ? "下午" : "晚上"; return `今日 ${p} ${h % 12 === 0 ? 12 : h % 12}點${String(m).padStart(2, "0")}分`; };
      const pl = el("span", { class: "fc-per" }, per(nowT));
      const addB = el("button", { class: "primary", type: "button", disabled: true, onclick: async () => {
        const m = Number(mI.value); if (!(m >= 1) || !tI.value) return;
        addB.disabled = true;
        try { fc.st = await api("/api/focus", { action: "add", date: st.today || new Date().toISOString().slice(0, 10), time: tI.value, minutes: m, subject: sI.value }); fc.off = fc.st.now - Date.now(); fcRender(); fcSyncYpt(true); fcHistory(); toast("已新增"); }
        catch (e) { addB.disabled = false; toast("新增失敗：" + (e.message || "")); }
      } }, "新增");
      const chk = () => { addB.disabled = !(Number(mI.value) >= 1 && tI.value); pl.textContent = per(tI.value); };
      mI.addEventListener("input", chk); tI.addEventListener("input", chk);
      body.append(el("div", { class: "fc-add" },
        el("div", { class: "sub" }, "新增紀錄（僅限今日）"),
        el("div", { class: "fc-add-row fc-per-row" }, pl, tI),
        el("div", { class: "fc-add-row" }, sI, mI, addB)));
      const stBox = el("div", { class: "fc-stats" }, el("div", { class: "empty" }, "統計讀取中"));
      body.append(stBox);
      api("/api/focus", { action: "stats" }).then((s) => {
        const days = s.days || [], wk = {}, mo = {};
        const mon = (d) => { const t = new Date(d + "T00:00:00Z"); const k = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - k); return t.toISOString().slice(0, 10); };
        days.forEach((x) => { wk[mon(x.date)] = (wk[mon(x.date)] || 0) + x.sec; mo[x.date.slice(0, 7)] = (mo[x.date.slice(0, 7)] || 0) + x.sec; });
        const todayD = st.today || new Date().toISOString().slice(0, 10);
        const row = (k, v) => el("div", { class: "fc-st-r" }, el("span", {}, k), el("b", {}, v));
        const wkKeys = Object.keys(wk).sort().reverse().slice(0, 8), moKeys = Object.keys(mo).sort().reverse().slice(0, 12);
        stBox.replaceChildren(
          el("div", { class: "fc-st-top" },
            el("div", {}, el("i", {}, "歷史總計"), el("b", {}, fmtFull(s.total || 0))),
            el("div", {}, el("i", {}, "本週"), el("b", {}, fmtFull(wk[mon(todayD)] || 0))),
            el("div", {}, el("i", {}, "本月"), el("b", {}, fmtFull(mo[todayD.slice(0, 7)] || 0)))),
          el("div", { class: "sub" }, "每週"), ...wkKeys.map((k) => row(k.slice(5).replace("-", "/") + " 起", fmtHM(wk[k]))),
          el("div", { class: "sub" }, "每月"), ...moKeys.map((k) => row(k.replace("-", "/"), fmtHM(mo[k]))),
          el("div", { class: "sub" }, "每日明細"));
      }).catch(() => stBox.replaceChildren(el("div", { class: "empty" }, "統計暫時無法讀取")));
      const groups = {};
      (st.history || []).forEach((x) => (groups[x.date] ||= []).push(x));
      const dates = Object.keys(groups).sort().reverse();
      if (!dates.length) body.append(el("div", { class: "empty" }, "還沒有紀錄"));
      dates.forEach((d) => {
        const tot = groups[d].reduce((s, x) => s + x.acc, 0);
        body.append(el("div", { class: "sub fc-dgh" }, el("span", {}, d.slice(5).replace("-", "/") + (d === st.today ? "　今天" : "")), el("b", {}, fmtHM(tot))));
        const ul = el("ul", { class: "list" });
        groups[d].forEach((x) => ul.append(el("li", { class: "item" },
          el("div", { class: "t" }, `${hm(x.start)}–${x.end ? hm(x.end) : ""}　${x.subject || "其他"}`),
          el("b", {}, fmtHM(x.acc)),
          el("button", { class: "ghost fc-del", onclick: async (ev) => {
            const li = ev.target.closest("li"), ul = li.parentNode, hd = ul.previousSibling; li.remove();
            if (!ul.children.length) { ul.remove(); if (hd) hd.remove(); }
            try { const r = await api("/api/focus", { action: "delete", id: x.id }); fc.st = r; fc.off = r.now - Date.now(); fcRender(); fcSyncYpt(true); }
            catch (e) { toast("刪除失敗：" + (e.message || "")); fcHistory(); }
          } }, "刪除"))));
        body.append(ul);
      });
    }
    $("fc-hist").onclick = () => { fcHistory(); $("fc-dialog").showModal(); };
    $("fc-close").onclick = () => $("fc-dialog").close();
    $("fc-dialog").addEventListener("click", (e) => { if (e.target === $("fc-dialog")) $("fc-dialog").close(); });
    fcLoad(); setInterval(fcRender, 1000); setInterval(fcLoad, 8000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) fcLoad(); });
    // V2 is explicitly opt-in and observes the existing rendered task/focus UI.
    // No new task store, API client or timer is installed.
    if (qs.get("ui") === "v2") {
      import("./ui-live-v2.js").then(({ mountLiveV2 }) => mountLiveV2())
        .catch((error) => console.warn("V2 UI unavailable; default interface retained", error));
    }
    load();
    setInterval(() => {
      const previousSlot = activeScheduleKey;
      renderNow();
      if (previousSlot !== activeScheduleKey) {
        if ((state.today || "") !== taipeiNow().date) load(true);
        else renderTasks();
      }
    }, 30000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) load(true); });
    if ("serviceWorker" in navigator && location.protocol.startsWith("http")) navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  init();
})();
