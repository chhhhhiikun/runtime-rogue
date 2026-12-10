import "./styles.css";

import * as monaco from "monaco-editor";
import { type MonacoEditor, createEditor, getCode, setCode, insertText, colorizeCode, READ_ITEMS, UNLOCKABLE_ITEMS } from "./ui/editor";
import { MAX_ENERGY, MAX_DAEMON_COST, ERROR_TYPES, type CombatState, type ErrorType } from "./game/state";
import { HAND_SIZE, CARDS, CARD_UPGRADE_DESCRIPTIONS, getCardBaseCost, type CardId } from "./game/cards";
import { CHARACTERS, getCharacter, getAllCharacterCards, type CharacterDef } from "./game/characters";
import { STAGES, type StageDef, type StageGimmick, type StoredValueGimmick, type WeaknessGimmick, type RngGimmick } from "./game/stages";
import { TUTORIAL_STEPS, TUTORIAL_COMPLETE_OVERLAY, TUTORIAL_COMPLETE_LOG } from "./game/tutorial";
import { LESSONS, type LessonDef } from "./game/lessons";
import { Deck } from "./game/deck";
import { applyAction } from "./game/actions";
import { askConfirm, isConfirmOpen } from "./ui/confirm";
import { mountBuildInfo } from "./ui/buildInfo";
import { runUserCode, cancelUserCode, type UnlockFunctions, type DeckSnapshot } from "./sandbox/runCode";
import type { RunResult } from "./sandbox/worker";
import { PLUGINS, getPlugin, type PluginEffect } from "./game/plugins";
import { EVENTS, getEvent, rollOutcome, type EventOutcomeEffect } from "./game/events";
import { generateMap, findNode, type RunMap, type MapNode, type NodeType } from "./game/mapgen";
import {
  render, renderPileCards,
  appendLog, clearLog,
  appendConsoleLog, clearConsoleLog,
  showOverlay, hideOverlay,
  setEnemyName, setStageLabel, setDeckCount, setGimmick,
  resetRunLog, getRunLog,
} from "./ui/render";

// ── 型 ─────────────────────────────────────────────────────────────

interface EditorEntry {
  editor: MonacoEditor;
  widget: HTMLElement;
  titleEl: HTMLSpanElement;
  runBtn: HTMLButtonElement | null;
  autoBtn: HTMLButtonElement | null;
  autorun: boolean;
  delBtn: HTMLButtonElement;
  errorEl: HTMLElement;
  wrap: HTMLElement;
  kind: "main" | "library";
  resyncLayout: () => void;
}

interface EditorSaveEntry {
  title: string;
  kind: "main" | "library";
  code: string;
  x: number; y: number; w: number; h: number;
}

interface EditorPreset {
  name: string;
  savedAt: number;
  mainLibrary: EditorSaveEntry[];
  daemonCode: string;
}

interface CharacterStats {
  clears: number;
  bestClearMs: number | null;
  gameOvers: number;
}
type PlayStats = Record<string, CharacterStats>;

// ── キャンバス状態 ──────────────────────────────────────────────────

const canvasRoot = document.getElementById("canvas-root")!;
const canvasEl   = document.getElementById("canvas")!;

let cvX = 0, cvY = 0, cvScale = 1;
let zTop = 10;

function updateCanvas(): void {
  canvasEl.style.transform = `translate(${cvX}px,${cvY}px) scale(${cvScale})`;
  document.getElementById("zoom-label")!.textContent = `${Math.round(cvScale * 100)}%`;
}

function bringToFront(w: HTMLElement): void {
  w.style.zIndex = String(++zTop);
}

// ── ウィジェットドラッグ ────────────────────────────────────────────

function setupDrag(widget: HTMLElement, handle: HTMLElement): void {
  let active = false;
  let sx = 0, sy = 0, sl = 0, st = 0;

  handle.addEventListener("mousedown", (e) => {
    if ((e.target as HTMLElement).closest("button,[contenteditable='true'],input")) return;
    e.preventDefault();
    e.stopPropagation();
    active = true;
    sx = e.clientX; sy = e.clientY;
    sl = parseFloat(widget.style.left) || 0;
    st = parseFloat(widget.style.top)  || 0;
    bringToFront(widget);
  });

  window.addEventListener("mousemove", (e) => {
    if (!active) return;
    widget.style.left = `${sl + (e.clientX - sx) / cvScale}px`;
    widget.style.top  = `${st + (e.clientY - sy) / cvScale}px`;
  });

  window.addEventListener("mouseup", () => {
    if (active) { active = false; saveEditorState(); }
  });
}

// ── ウィジェットリサイズ ────────────────────────────────────────────

function setupResize(widget: HTMLElement, onResize?: (w: number, h: number) => void): void {
  const body   = widget.querySelector<HTMLElement>(".widget-body")!;
  const handle = document.createElement("div");
  handle.className = "widget-resize-handle";
  body.appendChild(handle);

  let active = false;
  let sx = 0, sy = 0, sw = 0, sh = 0;

  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    active = true;
    sx = e.clientX; sy = e.clientY;
    sw = widget.offsetWidth;
    sh = widget.offsetHeight;
    bringToFront(widget);
  });

  window.addEventListener("mousemove", (e) => {
    if (!active) return;
    const minW = parseInt(widget.dataset.minW ?? "220");
    const w = Math.max(minW, sw + (e.clientX - sx) / cvScale);
    const h = Math.max(80,  sh + (e.clientY - sy) / cvScale);
    widget.style.width  = `${w}px`;
    widget.style.height = `${h}px`;
    onResize?.(w, h);
  });

  window.addEventListener("mouseup", () => {
    if (active) { active = false; saveEditorState(); }
  });
}

// ── キャンバスパン／ズーム ──────────────────────────────────────────

let panning = false;
let panSX = 0, panSY = 0, panCX = 0, panCY = 0;

canvasRoot.addEventListener("mousedown", (e) => {
  if ((e.target as HTMLElement).closest(".widget")) return;
  // ブラウザ標準の文字選択を止める。止めないと、素早く再ドラッグした時にダブルクリック扱いになって
  // エディタの行番号などが選択され、以降のドラッグがパンにならなくなる
  e.preventDefault();
  window.getSelection()?.removeAllRanges();
  // preventDefaultするとフォーカスが移らないため、背景クリックでエディタから外れる挙動は自前で保つ
  (document.activeElement as HTMLElement | null)?.blur();
  panning = true;
  panSX = e.clientX; panSY = e.clientY;
  panCX = cvX; panCY = cvY;
  canvasRoot.classList.add("panning");
});
window.addEventListener("mousemove", (e) => {
  if (!panning) return;
  cvX = panCX + (e.clientX - panSX);
  cvY = panCY + (e.clientY - panSY);
  updateCanvas();
});
window.addEventListener("mouseup", () => {
  panning = false;
  canvasRoot.classList.remove("panning");
});

// Ctrl/Cmd+ドラッグは、エディタ等ウィジェット上から始めてもキャンバスのパンとして扱う。
// Ctrl/Cmd+ホイールのズームと同じく、Monaco側の処理（テキスト選択等）より先に
// キャプチャ段で割り込む必要がある
window.addEventListener("mousedown", (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  e.stopPropagation();
  panning = true;
  panSX = e.clientX; panSY = e.clientY;
  panCX = cvX; panCY = cvY;
  canvasRoot.classList.add("panning");
}, { capture: true });

function zoomCanvasAt(clientX: number, clientY: number, deltaY: number): void {
  const factor   = deltaY < 0 ? 1.1 : 1 / 1.1;
  const newScale = Math.min(3, Math.max(0.15, cvScale * factor));
  const rect     = canvasRoot.getBoundingClientRect();
  const mx = clientX - rect.left;
  const my = clientY - rect.top;
  cvX = mx - (mx - cvX) * (newScale / cvScale);
  cvY = my - (my - cvY) * (newScale / cvScale);
  cvScale = newScale;
  updateCanvas();
}

canvasRoot.addEventListener("wheel", (e) => {
  // ウィジェット（エディタ等）上では、その場でのスクロールを優先する
  // （Ctrl/Cmd+ホイールは下記のwindowのキャプチャ段リスナーが優先的に処理する）
  if ((e.target as HTMLElement).closest(".widget")) return;
  e.preventDefault();
  zoomCanvasAt(e.clientX, e.clientY, e.deltaY);
}, { passive: false });

// Ctrl/Cmd+ホイールは、Monaco等ウィジェット側の処理より先に（キャプチャ段で）
// 割り込んでキャンバスのズームとして扱う。カーソルがエディタ上にあっても効くようにするため。
window.addEventListener("wheel", (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  e.stopPropagation();
  zoomCanvasAt(e.clientX, e.clientY, e.deltaY);
}, { passive: false, capture: true });

document.getElementById("reset-view-btn")!.addEventListener("click", () => {
  cvX = 0; cvY = 0; cvScale = 1;
  updateCanvas();
});

// ── ウィジェット生成ヘルパ ──────────────────────────────────────────

function createWidget(
  id: string,
  title: string,
  x: number, y: number, w: number,
  bodyHTML: string,
  opts: { editableTitle?: boolean } = {},
): { widget: HTMLElement; titleEl: HTMLSpanElement } {
  const widget = document.createElement("div");
  widget.className = "widget";
  widget.id = `w-${id}`;
  widget.style.cssText = `left:${x}px;top:${y}px;width:${w}px;`;

  const header = document.createElement("div");
  header.className = "widget-header";

  const titleEl = document.createElement("span");
  titleEl.className = "widget-title";
  titleEl.textContent = title;

  if (opts.editableTitle) {
    let savedName = title;
    titleEl.title = "ダブルクリックで名前を変更";
    titleEl.addEventListener("dblclick", () => {
      titleEl.contentEditable = "true";
      titleEl.focus();
      const r = document.createRange();
      r.selectNodeContents(titleEl);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(r);
    });
    titleEl.addEventListener("blur", () => {
      titleEl.contentEditable = "false";
      savedName = titleEl.textContent?.trim() || savedName;
      titleEl.textContent = savedName;
      saveEditorState();
    });
    titleEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); titleEl.blur(); }
      if (e.key === "Escape") { titleEl.textContent = savedName; titleEl.blur(); }
    });
  }

  const actions = document.createElement("div");
  actions.className = "widget-header-actions";
  header.append(titleEl, actions);
  widget.appendChild(header);

  const body = document.createElement("div");
  body.className = "widget-body";
  body.innerHTML = bodyHTML;
  widget.appendChild(body);

  setupDrag(widget, header);
  widget.addEventListener("mousedown", () => bringToFront(widget));
  canvasEl.appendChild(widget);

  return { widget, titleEl };
}

// ── パイルモーダル ──────────────────────────────────────────────────

function buildPileModal(): void {
  const modal = document.createElement("div");
  modal.id = "pile-modal";
  modal.className = "pile-modal hidden";

  const backdrop = document.createElement("div");
  backdrop.className = "pile-backdrop";
  backdrop.addEventListener("click", closePileModal);

  const popup = document.createElement("div");
  popup.className = "pile-popup";
  popup.innerHTML = `
    <div class="pile-popup-header">
      <span id="pile-popup-title" class="pile-popup-title"></span>
      <button class="pile-popup-close" id="pile-close-btn">✕</button>
    </div>
    <div id="pile-popup-cards" class="pile-popup-cards"></div>
  `;

  modal.append(backdrop, popup);
  document.body.appendChild(modal);

  document.getElementById("pile-close-btn")!.addEventListener("click", closePileModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closePileModal(); closeRewardModal(); }
  });
}

function openPileModal(cards: CardId[], title: string): void {
  document.getElementById("pile-popup-title")!.textContent = title;
  const cardsEl = document.getElementById("pile-popup-cards")!;
  cardsEl.innerHTML = "";
  cardsEl.appendChild(renderPileCards(cards, state?.upgradedCardIds));
  document.getElementById("pile-modal")!.classList.remove("hidden");
}

function closePileModal(): void {
  document.getElementById("pile-modal")?.classList.add("hidden");
}

// ── サイクラーモーダル ──────────────────────────────────────────────

function buildCyclerModal(): void {
  const modal = document.createElement("div");
  modal.id = "cycler-modal";
  modal.className = "pile-modal hidden";

  const backdrop = document.createElement("div");
  backdrop.className = "pile-backdrop";

  const popup = document.createElement("div");
  popup.className = "pile-popup";
  popup.innerHTML = `
    <div class="pile-popup-header">
      <span id="cycler-modal-title" class="pile-popup-title">🔄 捨てるカードを選択</span>
    </div>
    <div id="cycler-modal-cards" class="pile-popup-cards cycler-cards-grid"></div>
    <div class="cycler-footer">
      <span id="cycler-counter" class="cycler-counter-text">選択: 0 / 0</span>
      <button id="cycler-confirm-btn" class="widget-btn primary" disabled>確定</button>
    </div>
  `;

  modal.append(backdrop, popup);
  document.body.appendChild(modal);
}

function openCyclerModal(n: number, hand: CardId[], onConfirm: (toDiscard: CardId[]) => void): void {
  const titleEl    = document.getElementById("cycler-modal-title")!;
  const cardsEl    = document.getElementById("cycler-modal-cards")!;
  const counterEl  = document.getElementById("cycler-counter")!;
  const confirmBtn = document.getElementById("cycler-confirm-btn") as HTMLButtonElement;

  const selectable = hand.filter(id => id !== "cycler");
  const actualN    = Math.min(n, selectable.length);
  titleEl.textContent = `🔄 ${actualN}枚 捨てるカードを選択`;
  cardsEl.innerHTML = "";

  if (actualN === 0) {
    onConfirm([]);
    return;
  }

  const selected: boolean[] = selectable.map(() => false);

  const updateUI = (): void => {
    const count = selected.filter(Boolean).length;
    counterEl.textContent = `選択: ${count} / ${actualN}`;
    confirmBtn.disabled   = count !== actualN;
  };

  selectable.forEach((id, i) => {
    const def  = CARDS[id];
    if (!def) return;
    const card = document.createElement("div");
    card.className = "card cycler-selectable";
    card.innerHTML = `
      <span class="rarity-badge rarity-${def.rarity}"></span>
      <span class="sig">${def.signature}</span>
      <div class="desc">${def.description}</div>
    `;
    card.addEventListener("click", () => {
      const count = selected.filter(Boolean).length;
      if (selected[i]) {
        selected[i] = false;
        card.classList.remove("cycler-selected");
      } else if (count < actualN) {
        selected[i] = true;
        card.classList.add("cycler-selected");
      }
      updateUI();
    });
    cardsEl.appendChild(card);
  });

  updateUI();

  confirmBtn.onclick = () => {
    const toDiscard = selectable.filter((_, i) => selected[i]);
    closeCyclerModal();
    onConfirm(toDiscard);
  };

  document.getElementById("cycler-modal")!.classList.remove("hidden");
}

function closeCyclerModal(): void {
  document.getElementById("cycler-modal")?.classList.add("hidden");
}

// ── 報酬モーダル ────────────────────────────────────────────────────

function buildRewardModal(): void {
  const modal = document.createElement("div");
  modal.id = "reward-modal";
  modal.className = "pile-modal hidden";

  const backdrop = document.createElement("div");
  backdrop.className = "pile-backdrop";

  const popup = document.createElement("div");
  popup.className = "pile-popup";
  popup.innerHTML = `
    <div class="pile-popup-header">
      <span class="pile-popup-title">✨ 報酬カードを選択</span>
      <button id="reward-deck-btn" class="pile-popup-close">🃏 デッキ確認</button>
      <button class="pile-popup-close" id="reward-skip-btn">スキップ →</button>
    </div>
    <div id="reward-cards" class="pile-popup-cards reward-cards-grid"></div>
    <div class="reward-footer">デッキに追加するカードを 1 枚選んでください（スキップ可）</div>
  `;

  modal.append(backdrop, popup);
  document.body.appendChild(modal);

  document.getElementById("reward-deck-btn")!.addEventListener("click", () => {
    openPileModal([...deckCards], `デッキ (${deckCards.length}枚)`);
  });

  document.getElementById("reward-skip-btn")!.addEventListener("click", () => {
    closeRewardModal();
    startBattle();
  });
}

function showRewardScreen(char: CharacterDef, onPick: (id: CardId | null) => void): void {
  // 重み付きランダム: Common 69% / Uncommon 20% / Rare 10% / Fatal 1%
  const pickWeighted = (): CardId | null => {
    const r = Math.random();
    let pool: CardId[];
    if (r < 0.69)      pool = char.cardPool.common;
    else if (r < 0.89) pool = char.cardPool.uncommon;
    else if (r < 0.99) pool = char.cardPool.rare;
    else               pool = char.cardPool.fatal;
    if (pool.length === 0) pool = char.cardPool.common;
    return pool[Math.floor(Math.random() * pool.length)] ?? null;
  };

  const choices: CardId[] = [];
  const seen = new Set<CardId>();
  for (let tries = 0; tries < 30 && choices.length < 3; tries++) {
    const picked = pickWeighted();
    if (picked && !seen.has(picked)) { seen.add(picked); choices.push(picked); }
  }

  const cardsEl = document.getElementById("reward-cards")!;
  cardsEl.innerHTML = "";

  for (const id of choices) {
    const def  = CARDS[id];
    if (!def) continue;
    const wrap = document.createElement("div");
    wrap.className = "reward-card-wrap";

    const card = document.createElement("div");
    card.className = "card reward-card";
    card.dataset.rarity = def.rarity;
    card.innerHTML = `
      <span class="rarity-badge rarity-${def.rarity}"></span>
      <span class="sig">${def.signature}</span>
      <div class="desc">${def.description}</div>
    `;

    const btn = document.createElement("button");
    btn.className = "widget-btn primary reward-pick-btn";
    btn.textContent = "デッキに追加";
    btn.addEventListener("click", () => {
      closeRewardModal();
      onPick(id);
    });

    wrap.append(card, btn);
    cardsEl.appendChild(wrap);
  }

  document.getElementById("reward-skip-btn")!.onclick = () => {
    closeRewardModal();
    onPick(null);
  };

  document.getElementById("reward-modal")!.classList.remove("hidden");
}

function closeRewardModal(): void {
  document.getElementById("reward-modal")?.classList.add("hidden");
}

// ── 勝利（次へ進む）モーダル ──────────────────────────────────────────

function buildVictoryModal(): void {
  const modal = document.createElement("div");
  modal.id = "victory-modal";
  modal.className = "pile-modal hidden";

  const backdrop = document.createElement("div");
  backdrop.className = "pile-backdrop";

  const popup = document.createElement("div");
  popup.className = "pile-popup victory-popup";
  popup.innerHTML = `
    <div class="pile-popup-header">
      <span class="pile-popup-title">✅ ステージクリア</span>
    </div>
    <div id="victory-body" class="victory-body"></div>
    <div class="victory-footer">
      <button id="victory-continue-btn" class="widget-btn primary">次へ進む →</button>
    </div>
  `;

  modal.append(backdrop, popup);
  document.body.appendChild(modal);
}

function showVictoryModal(lines: string[], onContinue: () => void): void {
  const bodyEl = document.getElementById("victory-body")!;
  bodyEl.innerHTML = lines.map(l => `<div>${l}</div>`).join("");
  const btn = document.getElementById("victory-continue-btn") as HTMLButtonElement;
  btn.onclick = () => {
    closeVictoryModal();
    onContinue();
  };
  document.getElementById("victory-modal")!.classList.remove("hidden");
}

function closeVictoryModal(): void {
  document.getElementById("victory-modal")?.classList.add("hidden");
}

// ── エディタプリセットモーダル ────────────────────────────────────────

function buildPresetModal(): void {
  const modal = document.createElement("div");
  modal.id = "preset-modal";
  modal.className = "pile-modal hidden";

  const backdrop = document.createElement("div");
  backdrop.className = "pile-backdrop";
  backdrop.addEventListener("click", closePresetModal);

  const popup = document.createElement("div");
  popup.className = "pile-popup preset-popup";
  popup.innerHTML = `
    <div class="pile-popup-header">
      <span class="pile-popup-title">🧩 エディタプリセット</span>
      <button class="pile-popup-close" id="preset-modal-close">✕</button>
    </div>
    <div class="preset-warning">⚠ 保存していないエディタ情報は破棄されます</div>
    <div class="preset-save-row">
      <input type="text" id="preset-name-input" class="preset-name-input" placeholder="プリセット名" maxlength="40" />
      <button id="preset-save-btn" class="widget-btn primary">現在の内容を保存</button>
    </div>
    <div id="preset-list" class="preset-list"></div>
    <div class="preset-footer">Main/Library/Daemonエディタの内容とレイアウトをまとめて保存・復元します</div>
  `;

  modal.append(backdrop, popup);
  document.body.appendChild(modal);

  document.getElementById("preset-modal-close")!.addEventListener("click", closePresetModal);

  const nameInput = document.getElementById("preset-name-input") as HTMLInputElement;
  const saveBtn   = document.getElementById("preset-save-btn") as HTMLButtonElement;
  saveBtn.addEventListener("click", () => {
    const name = nameInput.value.trim();
    if (!name) return;
    saveCurrentAsPreset(name);
    nameInput.value = "";
    renderPresetList();
  });
}

function renderPresetList(): void {
  const listEl = document.getElementById("preset-list")!;
  const presets = loadPresets().sort((a, b) => b.savedAt - a.savedAt);

  listEl.innerHTML = "";

  // 適用専用の組み込みプリセット（削除・上書き不可、常に先頭に表示）
  const blankRow = document.createElement("div");
  blankRow.className = "preset-row preset-row-builtin";
  blankRow.innerHTML = `
    <div class="preset-row-info">
      <span class="preset-row-name">デフォルト（空の状態）</span>
      <span class="preset-row-date">組み込み・適用専用</span>
    </div>
    <div class="preset-row-actions">
      <button class="widget-btn primary preset-apply-btn">適用</button>
    </div>
  `;
  blankRow.querySelector(".preset-apply-btn")!.addEventListener("click", async () => {
    if (!await askConfirm("デフォルト（空の状態）を適用しますか？（保存していないエディタ情報は破棄されます）")) return;
    applyBlankPreset();
    closePresetModal();
  });
  listEl.appendChild(blankRow);

  if (presets.length === 0) {
    const empty = document.createElement("div");
    empty.className = "pile-popup-empty";
    empty.textContent = "保存されたプリセットはありません";
    listEl.appendChild(empty);
    return;
  }

  for (const preset of presets) {
    const row = document.createElement("div");
    row.className = "preset-row";
    const savedDate = new Date(preset.savedAt).toLocaleString();
    row.innerHTML = `
      <div class="preset-row-info">
        <span class="preset-row-name">${escapeHtml(preset.name)}</span>
        <span class="preset-row-date">${savedDate}</span>
      </div>
      <div class="preset-row-actions">
        <button class="widget-btn primary preset-apply-btn">適用</button>
        <button class="widget-btn preset-overwrite-btn">保存</button>
        <button class="widget-btn danger preset-delete-btn">削除</button>
      </div>
    `;
    row.querySelector(".preset-apply-btn")!.addEventListener("click", async () => {
      if (!await askConfirm(`「${preset.name}」を適用しますか？（保存していないエディタ情報は破棄されます）`)) return;
      applyPreset(preset);
      closePresetModal();
    });
    row.querySelector(".preset-overwrite-btn")!.addEventListener("click", async () => {
      if (!await askConfirm(`「${preset.name}」を現在の内容で上書き保存しますか？`)) return;
      saveCurrentAsPreset(preset.name);
      renderPresetList();
    });
    row.querySelector(".preset-delete-btn")!.addEventListener("click", async () => {
      if (await askConfirm(`「${preset.name}」を削除しますか？`)) {
        deletePreset(preset.name);
        renderPresetList();
      }
    });
    listEl.appendChild(row);
  }
}

function showPresetModal(): void {
  renderPresetList();
  document.getElementById("preset-modal")!.classList.remove("hidden");
}

function closePresetModal(): void {
  document.getElementById("preset-modal")?.classList.add("hidden");
}

// ── プレイ履歴モーダル ────────────────────────────────────────────

function buildStatsModal(): void {
  const modal = document.createElement("div");
  modal.id = "stats-modal";
  modal.className = "pile-modal hidden";

  const backdrop = document.createElement("div");
  backdrop.className = "pile-backdrop";
  backdrop.addEventListener("click", closeStatsModal);

  const popup = document.createElement("div");
  popup.className = "pile-popup stats-popup";
  popup.innerHTML = `
    <div class="pile-popup-header">
      <span class="pile-popup-title">📊 プレイ履歴</span>
      <button class="pile-popup-close" id="stats-modal-close">✕</button>
    </div>
    <div id="stats-list" class="stats-list"></div>
  `;

  modal.append(backdrop, popup);
  document.body.appendChild(modal);

  document.getElementById("stats-modal-close")!.addEventListener("click", closeStatsModal);
}

function renderStatsList(): void {
  const listEl = document.getElementById("stats-list")!;
  const stats = loadStats();
  listEl.innerHTML = "";

  for (const char of CHARACTERS.filter(c => c.available)) {
    const s = getCharStats(stats, char.id);
    const row = document.createElement("div");
    row.className = "stats-row";
    row.innerHTML = `
      <div class="stats-row-name">${char.emoji} ${char.name}</div>
      <div class="stats-row-values">
        <span>クリア回数: <b>${s.clears}</b></span>
        <span>最短クリア: <b>${s.bestClearMs !== null ? formatClearTime(s.bestClearMs) : "-"}</b></span>
        <span>ゲームオーバー: <b>${s.gameOvers}</b></span>
      </div>
    `;
    listEl.appendChild(row);
  }
}

function showStatsModal(): void {
  renderStatsList();
  document.getElementById("stats-modal")!.classList.remove("hidden");
}

// ── ラン結果モーダル（クリア/ゲームオーバー時の振り返り） ────────────

function buildRunResultModal(): void {
  const modal = document.createElement("div");
  modal.id = "run-result-modal";
  modal.className = "pile-modal hidden";

  const backdrop = document.createElement("div");
  backdrop.className = "pile-backdrop";

  const popup = document.createElement("div");
  popup.className = "pile-popup stats-popup";
  popup.innerHTML = `
    <div class="pile-popup-header">
      <span class="pile-popup-title" id="run-result-title"></span>
    </div>
    <div class="run-result-summary" id="run-result-summary"></div>
    <div class="run-log-list" id="run-result-log"></div>
    <div class="run-result-footer">
      <button class="widget-btn primary" id="run-result-close-btn">ホームへ</button>
    </div>
  `;

  modal.append(backdrop, popup);
  document.body.appendChild(modal);

  document.getElementById("run-result-close-btn")!.addEventListener("click", () => {
    document.getElementById("run-result-modal")!.classList.add("hidden");
    showMenuScreen();
  });
}

function showRunResultModal(win: boolean): void {
  document.getElementById("run-result-title")!.textContent = win ? "🏆 CLEAR!" : "💀 GAME OVER";

  const totalBytes = loadTotalBytes();
  const summaryEl = document.getElementById("run-result-summary")!;
  summaryEl.innerHTML = `
    <span>キャラクター: <b>${selectedCharacter.emoji} ${selectedCharacter.name}</b></span>
    <span>このランで獲得したバイト: <b>${runByteEarned}</b></span>
    <span>累計バイト: <b>${totalBytes}</b></span>
  `;

  const logEl = document.getElementById("run-result-log")!;
  logEl.innerHTML = "";
  for (const entry of getRunLog()) {
    const line = document.createElement("div");
    line.className = `line ${entry.cls}`;
    line.textContent = entry.text;
    logEl.appendChild(line);
  }
  logEl.scrollTop = logEl.scrollHeight;

  document.getElementById("run-result-modal")!.classList.remove("hidden");
}

function closeStatsModal(): void {
  document.getElementById("stats-modal")?.classList.add("hidden");
}

// ── チュートリアルモーダル ────────────────────────────────────────────

function buildTutorialModal(): void {
  const modal = document.createElement("div");
  modal.id = "tutorial-modal";
  modal.className = "pile-modal hidden";

  const backdrop = document.createElement("div");
  backdrop.className = "pile-backdrop";

  const popup = document.createElement("div");
  popup.className = "pile-popup tutorial-popup";
  popup.innerHTML = `
    <div class="pile-popup-header">
      <span id="tutorial-modal-title" class="pile-popup-title">📘 チュートリアル</span>
    </div>
    <div id="tutorial-modal-body" class="tutorial-modal-body"></div>
    <div class="tutorial-modal-footer">
      <button id="tutorial-start-btn" class="widget-btn primary">はじめる →</button>
    </div>
  `;

  modal.append(backdrop, popup);
  document.body.appendChild(modal);
}

// ── 固定ウィジェット ────────────────────────────────────────────────

function buildEnemyWidget(): void {
  const { widget } = createWidget("enemy", "ENEMY", 20, 20, 260, `
    <div id="enemy-name-label" class="enemy-name">敵</div>
    <div id="enemy-intent" class="intent"></div>
    <div class="hp-row">
      <div class="hp-bar"><div id="enemy-hp-fill" class="hp-fill enemy"></div></div>
      <span id="enemy-hp-text" class="hp-text"></span>
    </div>
    <div id="enemy-overkill" class="overkill-row hidden"></div>
    <div id="enemy-status" class="status-row"></div>
  `);
  setupResize(widget);
}

function buildPlayerWidget(): void {
  const { widget } = createWidget("player", "PLAYER", 20, 210, 260, `
    <div class="player-name">あなた</div>
    <div class="hp-row">
      <div class="hp-bar"><div id="player-hp-fill" class="hp-fill player"></div></div>
      <span id="player-hp-text" class="hp-text"></span>
      <span id="player-block" class="block-badge"></span>
    </div>
    <div class="energy-row">⚡ Main Clock: <span id="energy-text"></span><span id="run-remaining" class="run-remaining"></span></div>
  `);
  setupResize(widget);
}

function buildLogWidget(): void {
  const { widget } = createWidget("log", "BATTLE LOG", 20, 380, 260, `<div id="log"></div>`);
  setupResize(widget, (_w, h) => {
    const log = document.getElementById("log");
    if (log) log.style.height = `${Math.max(40, h - 52)}px`;
  });
}

function buildDeckWidget(): void {
  const { widget } = createWidget("deck", "DECK", 300, 20, 370, `
    <div class="deck-section-label">手札</div>
    <div id="hand" class="card-list"></div>
    <div class="pile-buttons">
      <button id="show-deck-btn"    class="pile-btn">🃏 デッキ <span class="pile-count" id="deck-count">0</span>枚</button>
      <button id="show-discard-btn" class="pile-btn">🗑 捨て札 <span class="pile-count" id="discard-count">0</span>枚</button>
      <button id="show-draw-btn"    class="pile-btn">📚 山札 <span class="pile-count" id="draw-count">0</span>枚</button>
    </div>
  `);
  setupResize(widget);

  document.getElementById("show-deck-btn")!.addEventListener("click", () => {
    openPileModal([...deckCards], `デッキ全体 (${deckCards.length}枚)`);
  });
  document.getElementById("show-discard-btn")!.addEventListener("click", () => {
    openPileModal(deck.discardPile, `捨て札 (${deck.discardPile.length}枚)`);
  });
  document.getElementById("show-draw-btn")!.addEventListener("click", () => {
    openPileModal(deck.drawPile, `山札 (${deck.drawPile.length}枚)`);
  });
}

function buildConsoleWidget(): void {
  const { widget } = createWidget("console", "CONSOLE", 300, 440, 370, `
    <div id="console-output"></div>
    <div class="console-input-row">
      <span class="console-prompt">&gt;</span>
      <input id="console-input" class="console-input" placeholder="mainClock(), comboCount()..." spellcheck="false" />
    </div>
  `);
  setupResize(widget, (_w, h) => {
    const el = document.getElementById("console-output");
    if (el) el.style.height = `${Math.max(40, h - 76)}px`;
  });

  document.getElementById("console-input")!.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const input = e.currentTarget as HTMLInputElement;
    const expr = input.value.trim();
    if (!expr) return;
    input.value = "";

    // deploy <fn名>: 手札のカードをDaemonへ永久デプロイする
    const deployMatch = /^deploy\s+(\S+)$/.exec(expr);
    if (deployMatch) {
      if (busy || over) {
        appendConsoleLog([`> ${expr}`, "[error] 実行中はデプロイできません"]);
        return;
      }
      const fnName = deployMatch[1];
      const BLOCKED_FNS = ["forceQuit", "cycler"];
      if (BLOCKED_FNS.includes(fnName)) {
        appendConsoleLog([`> ${expr}`, `[error] 「${fnName}」はDaemonにデプロイできません`]);
        return;
      }
      const id = deck.hand.find(cid => CARDS[cid]?.fn === fnName);
      if (!id) {
        appendConsoleLog([`> ${expr}`, `[error] 手札に "${fnName}" が見つかりません`]);
        return;
      }
      const deployCost = getCardBaseCost(id) * 2;
      if (state.energy < deployCost) {
        appendConsoleLog([`> ${expr}`, `[error] Main Clock不足: デプロイには ${deployCost} 必要ですが残り ${state.energy} です`]);
        return;
      }
      state.energy -= deployCost;
      deck.deploy(id);
      appendConsoleLog([`> ${expr}`, `✅ 「${fnName}」をDaemonへデプロイしました（Main Clock -${deployCost}）`]);
      render(state, deck, getDisabledCards());
      updateDaemonDisplay();
      return;
    }

    // エディタと同じアンロック制限を適用
    const readFns: Record<string, () => unknown> = {
      mainClock:         () => state.energy,
      daemonCost:        () => state.daemonCost,
      comboCount:        () => state.comboCount,
      sameActionStreak:  () => state.sameActionStreak,
      storedValue:       () => state.storedValue,
      turnsSinceRelease: () => state.turnsSinceRelease,
      rngSeed:           () => state.rngSeed,
      missStreak:        () => state.missStreak,
      seedLockRemaining: () => state.seedLockRemaining,
    };
    if (devUnlocks.enemyHp)             readFns["enemyHp"]             = () => state.enemy.hp;
    if (devUnlocks.myHp)                readFns["myHp"]                = () => state.player.hp;
    if (devUnlocks.myBlock)             readFns["myBlock"]             = () => state.player.block;
    if (devUnlocks.enemyBlock)          readFns["enemyBlock"]          = () => state.enemy.block;
    if (devUnlocks.enemyIntent)         readFns["enemyIntent"]         = () => ({ ...state.enemy.intent });
    if (devUnlocks.damageDealtThisTurn) readFns["damageDealtThisTurn"] = () => state.damageDealtThisTurn;
    if (devUnlocks.comboIncrement)      readFns["comboIncrement"]      = () => state.comboIncrement;
    if (devUnlocks.turn)                readFns["turn"]                = () => state.turn;
    const toFn = (ids: CardId[]) => ids.map(id => CARDS[id]?.fn ?? id);
    if (devUnlocks.myHand)     readFns["myHand"]     = () => toFn([...deck.hand]);
    if (devUnlocks.myDeck)     readFns["myDeck"]     = () => toFn([...deckCards]);
    if (devUnlocks.myDrawPile) readFns["myDrawPile"] = () => toFn([...deck.drawPile]);
    if (devUnlocks.myDiscard)  readFns["myDiscard"]  = () => toFn([...deck.discardPile]);
    if (devUnlocks.myDeployed) readFns["myDeployed"] = () => toFn([...deck.deployedCards]);
    const names  = Object.keys(readFns);
    const values = Object.values(readFns);
    try {
      // eslint-disable-next-line no-new-func
      const result = new Function(...names, `"use strict"; return (${expr})`)(...values);
      appendConsoleLog([`> ${expr}`, `← ${JSON.stringify(result)}`]);
    } catch (err) {
      appendConsoleLog([`> ${expr}`, `[error] ${err instanceof Error ? err.message : String(err)}`]);
    }
  });
}

// ── Daemon ウィジェット（常駐・削除不可・1つだけ） ───────────────────

let daemonEditor: MonacoEditor;

function buildDaemonWidget(): void {
  const { widget } = createWidget("daemon", "DAEMON", 700, 440, 370, `
    <div class="daemon-status-row">🔧 Daemon Cost: <span id="daemon-cost-text">0 / 0</span></div>
    <div class="daemon-deployed-row">デプロイ済み: <span id="daemon-deployed-list">(なし)</span></div>
    <div class="editor-wrap" id="daemon-editor-wrap"></div>
  `);
  widget.classList.add("editor-widget", "daemon-widget");
  setupResize(widget, (_w, h) => {
    const wrap = document.getElementById("daemon-editor-wrap");
    if (wrap) wrap.style.height = `${Math.max(60, h - 84)}px`;
  });

  const wrap = document.getElementById("daemon-editor-wrap")!;
  const savedCode = loadDaemonCode() ?? "";
  daemonEditor = createEditor(wrap, savedCode, () => deck?.deployedCards ?? [], () => devUnlocks);
  daemonEditor.onDidFocusEditorWidget(() => { lastFocused = daemonEditor; });
  daemonEditor.onDidChangeModelContent(() => debouncedSaveDaemonCode());
}

function loadDaemonCode(): string | null {
  try {
    return localStorage.getItem("runtime_rogue_daemon_code");
  } catch {
    return null;
  }
}

let daemonSaveTimer: ReturnType<typeof setTimeout> | null = null;
function debouncedSaveDaemonCode(): void {
  if (daemonSaveTimer) clearTimeout(daemonSaveTimer);
  daemonSaveTimer = setTimeout(() => {
    if (tutorialMode) return; // チュートリアル中は上書きしない
    try {
      localStorage.setItem("runtime_rogue_daemon_code", getCode(daemonEditor));
    } catch {
      // ignore storage errors
    }
  }, 200);
}

function updateDaemonDisplay(): void {
  const costEl = document.getElementById("daemon-cost-text");
  if (costEl && state) costEl.textContent = `${state.daemonCost} / ${state.maxDaemonCost}`;
  const listEl = document.getElementById("daemon-deployed-list");
  if (listEl && deck) {
    const names = deck.deployedCards.map(id => CARDS[id]?.fn ?? id);
    listEl.textContent = names.length > 0 ? names.join(", ") : "(なし)";
  }
}

// ── エディタウィジェット ────────────────────────────────────────────

const entries: EditorEntry[] = [];
let lastFocused: MonacoEditor | null = null;

// Debounce timer for auto-save
let saveTimer: ReturnType<typeof setTimeout> | null = null;
function debouncedSave(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveEditorState, 100);
}

function snapshotEditors(): EditorSaveEntry[] {
  return entries.map(e => ({
    title: e.titleEl.textContent ?? "",
    kind: e.kind,
    code: getCode(e.editor),
    x: parseFloat(e.widget.style.left) || 0,
    y: parseFloat(e.widget.style.top)  || 0,
    // 非表示中（キャラクター選択画面など）はoffsetが0になるため、指定済みの大きさを使う
    w: e.widget.offsetWidth || parseFloat(e.widget.style.width) || 460,
    h: e.widget.offsetHeight || parseFloat(e.widget.style.height) || 300,
  }));
}

function saveEditorState(): void {
  if (tutorialMode) return; // チュートリアル中のエディタは通常保存を上書きしない
  try {
    localStorage.setItem("runtime_rogue_editors", JSON.stringify(snapshotEditors()));
  } catch {
    // ignore storage errors
  }
}

function loadEditorState(): EditorSaveEntry[] | null {
  try {
    const raw = localStorage.getItem("runtime_rogue_editors");
    if (!raw) return null;
    return JSON.parse(raw) as EditorSaveEntry[];
  } catch {
    return null;
  }
}

// ── エディタプリセット ──────────────────────────────────────────────

function loadPresets(): EditorPreset[] {
  try {
    const raw = localStorage.getItem("runtime_rogue_presets");
    if (!raw) return [];
    return JSON.parse(raw) as EditorPreset[];
  } catch {
    return [];
  }
}

function savePresets(presets: EditorPreset[]): void {
  try {
    localStorage.setItem("runtime_rogue_presets", JSON.stringify(presets));
  } catch {
    // ignore storage errors
  }
}

// ── プレイ履歴（クリア回数・最短クリア時間・ゲームオーバー回数） ──────
// キャラクターごとにローカル保存する。タブを閉じる/中断した場合は
// finish()の実際の勝敗判定を通らないため、ゲームオーバー回数には加算されない。

function loadStats(): PlayStats {
  try {
    const raw = localStorage.getItem("runtime_rogue_stats");
    if (!raw) return {};
    return JSON.parse(raw) as PlayStats;
  } catch {
    return {};
  }
}

function saveStats(stats: PlayStats): void {
  try {
    localStorage.setItem("runtime_rogue_stats", JSON.stringify(stats));
  } catch {
    // ignore storage errors
  }
}

function getCharStats(stats: PlayStats, characterId: string): CharacterStats {
  return stats[characterId] ?? { clears: 0, bestClearMs: null, gameOvers: 0 };
}

function recordClear(characterId: string, elapsedMs: number): void {
  const stats = loadStats();
  const cur = getCharStats(stats, characterId);
  stats[characterId] = {
    clears: cur.clears + 1,
    bestClearMs: cur.bestClearMs === null ? elapsedMs : Math.min(cur.bestClearMs, elapsedMs),
    gameOvers: cur.gameOvers,
  };
  saveStats(stats);
}

function recordGameOver(characterId: string): void {
  const stats = loadStats();
  const cur = getCharStats(stats, characterId);
  stats[characterId] = { ...cur, gameOvers: cur.gameOvers + 1 };
  saveStats(stats);
}

// ── バイト（永続メタ進行通貨）・キャッシュ（ラン単位通貨） ────────────
// バイトはステージクリアのたび即座にlocalStorageへ加算される（ランがゲームオーバーで終わっても失われない）。
// キャッシュはラン中のみメモリ上で保持し、ラン終了（勝利・敗北）でリセットされる。

function loadTotalBytes(): number {
  try {
    const raw = localStorage.getItem("runtime_rogue_bytes");
    return raw ? Number(raw) || 0 : 0;
  } catch {
    return 0;
  }
}

function addBytes(amount: number): number {
  const total = loadTotalBytes() + amount;
  try {
    localStorage.setItem("runtime_rogue_bytes", String(total));
  } catch {
    // ignore storage errors
  }
  return total;
}

// baseに±rangeの一様乱数ジッターを乗せた整数を返す
function jitterReward(base: number, range: number): number {
  return base + Math.floor(Math.random() * (range * 2 + 1)) - range;
}

const BYTE_JITTER = 20;
const CASH_JITTER = 150;
const BOSS_CLEAR_BONUS = 1500;

// bytesが足りていれば消費して永続化し true を返す。足りなければ何もせず false
function trySpendBytes(amount: number): boolean {
  const total = loadTotalBytes();
  if (total < amount) return false;
  try {
    localStorage.setItem("runtime_rogue_bytes", String(total - amount));
  } catch {
    // ignore storage errors
  }
  return true;
}

// パッケージマネージャ: キャッシュ（ラン単位・揮発性）を消費する
function trySpendCash(amount: number): boolean {
  if (runCash < amount) return false;
  runCash -= amount;
  updateCashLabel();
  return true;
}

// ── レッスン（購入済みIDの永続化） ────────────────────────────────────

function loadPurchasedLessons(): string[] {
  try {
    const raw = localStorage.getItem("runtime_rogue_lessons");
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

function isLessonPurchased(id: string): boolean {
  return loadPurchasedLessons().includes(id);
}

function purchaseLesson(id: string): void {
  const owned = loadPurchasedLessons();
  if (owned.includes(id)) return;
  owned.push(id);
  try {
    localStorage.setItem("runtime_rogue_lessons", JSON.stringify(owned));
  } catch {
    // ignore storage errors
  }
}

// ── アンロック関数（購入済みIDの永続化） ──────────────────────────────
// 購入済みIDのみtrueにしたUnlockFunctionsをdevUnlocksの初期値として使う（実ゲート化）。
// 「🔓アンロック（DEV）」パネルのトグルは、この購入記録とは独立にdevUnlocksをその場で上書きする
// テスト用スイッチとして扱う（ONで未購入でも使える化、OFFで購入済みでも一時的に塞げる）。

function loadPurchasedUnlocks(): Array<keyof UnlockFunctions> {
  try {
    const raw = localStorage.getItem("runtime_rogue_purchased_unlocks");
    return raw ? (JSON.parse(raw) as Array<keyof UnlockFunctions>) : [];
  } catch {
    return [];
  }
}

function computeUnlocksFromPurchases(): UnlockFunctions {
  const unlocks: UnlockFunctions = {
    enemyHp: false, myHp: false, myBlock: false, enemyBlock: false,
    damageDealtThisTurn: false, comboIncrement: false, turn: false,
    endTurn: true, enemyIntent: false, isUsable: false, // endTurn は購入不要・常にアンロック済み
    myDeck: false, myHand: false, myDrawPile: false, myDiscard: false, myDeployed: false,
    cardCost: false,
  };
  for (const key of loadPurchasedUnlocks()) unlocks[key] = true;
  return unlocks;
}

function isUnlockPurchased(key: keyof UnlockFunctions): boolean {
  return loadPurchasedUnlocks().includes(key);
}

function purchaseUnlock(key: keyof UnlockFunctions): void {
  const owned = loadPurchasedUnlocks();
  if (owned.includes(key)) return;
  owned.push(key);
  try {
    localStorage.setItem("runtime_rogue_purchased_unlocks", JSON.stringify(owned));
  } catch {
    // ignore storage errors
  }
  devUnlocks = { ...devUnlocks, [key]: true };
}

function updateCashLabel(): void {
  const el = document.getElementById("cash-label");
  if (el) el.textContent = `💰 ${runCash}`;
}

function formatClearTime(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, "0")}`;
}

function saveCurrentAsPreset(name: string): void {
  const preset: EditorPreset = {
    name,
    savedAt: Date.now(),
    mainLibrary: snapshotEditors(),
    daemonCode: getCode(daemonEditor),
  };
  const presets = loadPresets();
  const idx = presets.findIndex(p => p.name === name);
  if (idx !== -1) presets[idx] = preset;
  else presets.push(preset);
  savePresets(presets);
}

function applyPreset(preset: EditorPreset): void {
  clearAllEditors();
  for (const s of preset.mainLibrary) {
    addEditor(s.title, s.code, s.x, s.y, s.kind, s.h, s.w);
  }
  setCode(daemonEditor, preset.daemonCode);
  saveEditorState(); // 保存しないと、再読み込みで適用前の内容に戻る
}

// 適用専用の組み込みプリセット：何も書かれていないまっさらな状態を呼び出す
function applyBlankPreset(): void {
  clearAllEditors();
  addEditor("editor #1", "", 690, 20, "main");
  setCode(daemonEditor, "");
  saveEditorState();
}

function deletePreset(name: string): void {
  savePresets(loadPresets().filter(p => p.name !== name));
}

function addEditor(
  name: string, initial: string, x: number, y: number,
  kind: "main" | "library" = "main",
  savedH?: number,
  savedW?: number,
): EditorEntry {
  const idx = entries.length + 1;
  const displayName = name || (kind === "library" ? `library #${idx}` : `editor #${idx}`);

  const { widget, titleEl } = createWidget(
    `editor-${Date.now()}`,
    displayName,
    x, y, savedW || 460,
    `<div class="editor-wrap"></div><div class="editor-error"></div>`,
    { editableTitle: true },
  );

  widget.classList.add("editor-widget");

  if (savedH) {
    widget.style.height = `${savedH}px`;
  }

  if (kind === "library") {
    widget.classList.add("library-editor");
    widget.querySelector<HTMLElement>(".widget-header")!.classList.add("library-header");
    const badge = document.createElement("span");
    badge.className = "lib-badge";
    badge.textContent = "LIB";
    titleEl.insertAdjacentElement("afterend", badge);
  }

  const headerActions = widget.querySelector(".widget-header-actions")!;

  let runBtn: HTMLButtonElement | null = null;
  let autoBtn: HTMLButtonElement | null = null;
  if (kind === "main") {
    runBtn = document.createElement("button");
    runBtn.className = "widget-btn primary";
    runBtn.textContent = "▶ RUN";
    headerActions.appendChild(runBtn);

    autoBtn = document.createElement("button");
    autoBtn.className = "widget-btn autorun-btn";
    autoBtn.textContent = "⟳ AUTO";
    autoBtn.title = "endTurn() 到達時に自動でこのエディタを再実行し続けます";
    headerActions.appendChild(autoBtn);
  }

  const delBtn = document.createElement("button");
  delBtn.className = "widget-btn danger";
  delBtn.textContent = "✕";
  headerActions.appendChild(delBtn);

  const wrap    = widget.querySelector<HTMLElement>(".editor-wrap")!;
  const errorEl = widget.querySelector<HTMLElement>(".editor-error")!;

  const editor = createEditor(wrap, initial,
    () => deck?.hand ?? [],
    () => devUnlocks,
  );
  editor.onDidFocusEditorWidget(() => { lastFocused = editor; });
  editor.onDidChangeModelContent(() => debouncedSave());

  widget.dataset.minW = "320";
  const syncWrapHeight = (h: number): void => {
    const headerH = widget.querySelector<HTMLElement>(".widget-header")?.offsetHeight ?? 32;
    wrap.style.height = `${Math.max(80, h - headerH - errorEl.offsetHeight - 24)}px`;
    editor.layout();
  };
  setupResize(widget, (_w, h) => syncWrapHeight(h));
  // ロード直後は canvasRoot が非表示（offsetHeight=0）のため、この時点の同期は無意味。
  // ゲーム画面表示時に resyncLayout() 経由で改めて呼び直す。
  syncWrapHeight(widget.offsetHeight || savedH || 300);
  const resyncLayout = () => syncWrapHeight(widget.offsetHeight);

  const entry: EditorEntry = { editor, widget, titleEl, runBtn, autoBtn, autorun: false, delBtn, errorEl, wrap, kind, resyncLayout };
  entries.push(entry);
  applyAutoLock(); // AUTO中に追加されたエディタも操作できないようにする

  if (runBtn) runBtn.addEventListener("click", () => onRun(entry));
  if (autoBtn) autoBtn.addEventListener("click", () => toggleAutorun(entry));
  delBtn.addEventListener("click", () => removeEditor(entry));

  bringToFront(widget);
  if (entries.length === 1) lastFocused = editor;
  return entry;
}

function removeEditor(entry: EditorEntry): void {
  if (entries.length <= 1) return;
  const idx = entries.indexOf(entry);
  if (idx === -1) return;
  entry.editor.dispose();
  entry.widget.remove();
  entries.splice(idx, 1);
  if (lastFocused === entry.editor)
    lastFocused = entries[Math.min(idx, entries.length - 1)].editor;
  // AUTO中のエディタを削除した場合はAUTOも止め、他のボタンの無効化を解除する
  entry.autorun = false;
  applyAutoLock();
  saveEditorState(); // 保存しないと、再読み込みで削除したエディタが戻る
}

function getDisabledCards(): Set<CardId> | undefined {
  if (!state) return undefined;
  const s = new Set<CardId>();
  if (state.rebootUsedThisTurn) s.add("reboot");
  // Unique: 手札にある枚数分すべて使い切った場合のみ無効表示にする（1枚使っても残りがあれば引き続き使える）
  const handCounts = new Map<CardId, number>();
  for (const id of deck?.hand ?? []) {
    handCounts.set(id, (handCounts.get(id) ?? 0) + 1);
  }
  const usedCounts = new Map<CardId, number>();
  for (const id of state.uniqueUsedThisTurn) {
    const cid = id as CardId;
    usedCounts.set(cid, (usedCounts.get(cid) ?? 0) + 1);
  }
  for (const [id, usedCount] of usedCounts) {
    if (usedCount >= (handCounts.get(id) ?? 0)) s.add(id);
  }
  return s.size > 0 ? s : undefined;
}

function setAllRunButtons(enabled: boolean): void {
  entries.forEach((e) => { if (e.runBtn) e.runBtn.disabled = !enabled; });
  (document.getElementById("end-turn-btn") as HTMLButtonElement).disabled = !enabled;
  (document.getElementById("add-main-btn") as HTMLButtonElement).disabled = !enabled;
  (document.getElementById("add-lib-btn")  as HTMLButtonElement).disabled = !enabled;
}

function restoreButtons(): void {
  entries.forEach(e => {
    if (e.runBtn) {
      e.runBtn.disabled    = false;
      e.runBtn.textContent = "▶ RUN";
    }
  });
  (document.getElementById("end-turn-btn") as HTMLButtonElement).disabled = false;
  (document.getElementById("add-main-btn") as HTMLButtonElement).disabled = false;
  (document.getElementById("add-lib-btn")  as HTMLButtonElement).disabled = false;
  const runRemEl = document.getElementById("run-remaining");
  if (runRemEl) runRemEl.textContent = "";
  applyAutoLock();
}

// AUTO中は手動の操作（ターン終了・RUN・他のエディタのAUTO）を受け付けない。
// 自動実行の合間に別の処理が始まると、次の自動実行が捨てられてAUTOが点灯したまま止まるため
function applyAutoLock(): void {
  const autoEntry = entries.find(e => e.autorun);
  const reason = autoEntry ? "AUTOを停止すると操作できます" : "";
  const manualButtons = [
    document.getElementById("end-turn-btn") as HTMLButtonElement,
    ...entries.flatMap(e => e.runBtn ? [e.runBtn] : []),
  ];
  for (const btn of manualButtons) {
    btn.title = reason;
    if (autoEntry) btn.disabled = true;
    else if (!busy && !over) btn.disabled = false;
  }
  for (const e of entries) {
    if (!e.autoBtn) continue;
    const blocked = !!autoEntry && e !== autoEntry;
    e.autoBtn.disabled = blocked;
    e.autoBtn.title = blocked ? reason : "endTurn() 到達時に自動でこのエディタを再実行し続けます";
  }
}

// ── アンロック状態 ──────────────────────────────────────────────────

// チュートリアルはレール式に段階的アンロックしていく設計のため、DEFAULT_UNLOCKS（通常プレイ用）
// とは別に、原則ロック状態から開始させる。ただしendTurn()はStep5で使うため最初から使える扱いにする
// （functionキーワードと同じく、技術的なロックではなくStep5での物語上の紹介として扱う）
const TUTORIAL_INITIAL_UNLOCKS: UnlockFunctions = {
  enemyHp: false, myHp: false, myBlock: false, enemyBlock: false,
  damageDealtThisTurn: false, comboIncrement: false, turn: false,
  endTurn: true, enemyIntent: false, isUsable: false,
  myDeck: false, myHand: false, myDrawPile: false, myDiscard: false, myDeployed: false,
  cardCost: false,
};

let devUnlocks: UnlockFunctions = computeUnlocksFromPurchases();

function getDeckSnapshot(): DeckSnapshot {
  return {
    full:        [...deckCards],
    hand:        deck ? [...deck.hand]        : [],
    drawPile:    deck ? [...deck.drawPile]    : [],
    discardPile: deck ? [...deck.discardPile] : [],
  };
}

// ── ローグライク状態 ────────────────────────────────────────────────

const HEAL_RATE     = 0.10;

let activeStages: StageDef[] = STAGES;
const totalStages = () => activeStages.length;

let tutorialMode      = false;
let tutorialStepIndex = 0;

// チュートリアル中、Daemonをまだ教えていないステップではコード・実行の両方を無効化する
function tutorialDaemonLocked(): boolean {
  return tutorialMode && !TUTORIAL_STEPS[tutorialStepIndex]?.daemonEnabled;
}

// runUserCode()に渡すcharacterCards: チュートリアル中はキャラの全カードプールではなく、
// そのステップ専用のdeck（tutorialAttack等）だけを公開する
function getRunCharacterCards(): CardId[] {
  return tutorialMode
    ? TUTORIAL_STEPS[tutorialStepIndex].deck
    : getAllCharacterCards(selectedCharacter);
}

let selectedCharacter: CharacterDef = CHARACTERS[0];
let PLAYER_MAX_HP = selectedCharacter.hp;
let runStartTime = 0; // プレイ履歴用: 現在の周回(startGame)を開始したUnix時刻（tutorial中は未使用）
let runCash       = 0; // ラン単位（揮発性）通貨。ラン終了でリセット
let runByteEarned = 0; // このランで獲得したバイトの合計（run終了画面での表示用。tutorial中は未使用）

// パッケージマネージャ: プラグイン（ラン単位で持続）とリファクタリング済みカード（ラン単位で持続）
let runActivePluginIds: string[] = [];
let runUpgradedCardIds: string[] = [];

// 現在有効なプラグインの効果を、種別ごとに合算して返す（例: pluginBonus("maxHp") → 複数所持していれば合計）
function pluginBonus(kind: PluginEffect["kind"]): number {
  let total = 0;
  for (const id of runActivePluginIds) {
    const p = getPlugin(id);
    if (!p || p.effect.kind !== kind) continue;
    total += "amount" in p.effect ? p.effect.amount : p.effect.percent;
  }
  return total;
}

// プラグインを1つ付与する。即時に反映が必要な効果（最大HP）はここで即座に適用する。
// それ以外（毎ターンMain Clock等）は戦闘開始時にpluginBonus()経由で都度反映される。
function grantPlugin(id: string): void {
  if (runActivePluginIds.includes(id)) return;
  runActivePluginIds.push(id);
  const p = getPlugin(id);
  if (p?.effect.kind === "maxHp") {
    PLAYER_MAX_HP += p.effect.amount;
    runPlayerHp    += p.effect.amount;
  }
}

let deckCards: CardId[]   = [];
let runPlayerHp           = PLAYER_MAX_HP;
let currentStageIndex     = 0;
let runMap: RunMap | null = null;         // 今回のランのマップ（tutorial中は未使用）
let runCurrentNodeId: string | null = null; // 現在地のノードid（null=まだどのノードにも入っていない＝floor0選択待ち）
// 割り込みイベントの効果で、次の1戦闘だけに適用する保留効果（消費後はnull/falseに戻す）
let pendingNextBattleEnergyPenalty: number | null = null;
let pendingNextBattleIntentBoost = false;
let state: CombatState;
let deck: Deck;
let busy            = false;
let over            = false;
let startingBattle  = false; // startBattle()の多重起動防止（ボタン連打・二重クリック対策）
let devInvincible = false; // DEVパネルの無敵トグル（開発ビルドでのみ切り替えられる）
// 戦闘の通し番号。戦闘を始める・中断するたびに増やす。
// awaitの後で番号が変わっていたら、その処理は終わった戦闘のものなので何もしない
let battleId = 0;
let currentIntentIndex = 0; // intentPattern 内の現在位置

const INITIAL_CODE = `// 手札の関数を使って敵を倒そう！
// 例: if (enemyHp() <= 12) execute(); else attack();

attack();
`;

const LIBRARY_INITIAL_CODE = `// ライブラリ: ここで関数を定義してください
// メインエディタから呼び出せます
`;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ── ログ再生速度 ────────────────────────────────────────────────────
// バトルログ・演出（enemyTurn/action再生時のsleep）の速度倍率。1x/2x/4xを循環。
const LOG_SPEEDS = [1, 2, 4] as const;
function loadLogSpeed(): number {
  const raw = localStorage.getItem("runtime_rogue_log_speed");
  const n = raw ? Number(raw) : 1;
  return LOG_SPEEDS.includes(n as (typeof LOG_SPEEDS)[number]) ? n : 1;
}
let logSpeed = loadLogSpeed();
async function scaledSleep(ms: number): Promise<void> {
  await sleep(ms / logSpeed);
  // 確認ウィンドウの表示中は、再生やAUTOを先へ進めない
  while (isConfirmOpen()) await sleep(100);
}
function cycleLogSpeed(): void {
  const idx = LOG_SPEEDS.indexOf(logSpeed as (typeof LOG_SPEEDS)[number]);
  logSpeed = LOG_SPEEDS[(idx + 1) % LOG_SPEEDS.length];
  localStorage.setItem("runtime_rogue_log_speed", String(logSpeed));
  updateLogSpeedBtn();
}
function updateLogSpeedBtn(): void {
  const btn = document.getElementById("log-speed-btn");
  if (btn) btn.textContent = `⏩ ${logSpeed}x`;
}

// ── ターン開始バナー ────────────────────────────────────────────────
// ターンの切り替わりを画面中央に一瞬だけ表示する。表示中はアクション再生を止めて間を作る。
// （プレイヤーのコードはWorker内で既に実行済みなので、止まるのは再生であってコードではない）
const TURN_BANNER_MS = 700;
async function showTurnBanner(turn: number): Promise<void> {
  const el = document.getElementById("turn-banner");
  if (!el) {
    await scaledSleep(TURN_BANNER_MS);
    return;
  }
  el.textContent = `ターン ${turn}`;
  el.classList.remove("hidden", "fading");
  void el.offsetWidth; // アニメーションを毎回再生させるためリフローを強制する
  await scaledSleep(TURN_BANNER_MS);
  el.classList.add("fading");
  await scaledSleep(200);
  el.classList.add("hidden");
}

// ── 実行中の行ハイライト・カードハイライト ──────────────────────────
// バトルログのアクション再生に合わせて、そのアクションを起こしたコード行とカードを光らせる演出。
// 常時ONにはせず、好みでOFFにできるようトグルボタンを用意する
function loadHighlightEnabled(): boolean {
  return localStorage.getItem("runtime_rogue_highlight_enabled") !== "0"; // 未設定時はON
}
let highlightEnabled = loadHighlightEnabled();
function toggleHighlight(): void {
  highlightEnabled = !highlightEnabled;
  localStorage.setItem("runtime_rogue_highlight_enabled", highlightEnabled ? "1" : "0");
  updateHighlightBtn();
}
function updateHighlightBtn(): void {
  const btn = document.getElementById("highlight-toggle-btn");
  if (btn) {
    btn.textContent = highlightEnabled ? "✨ 演出ON" : "✨ 演出OFF";
    btn.classList.toggle("active", highlightEnabled);
  }
}

// 指定行をハイライトし、新しいdecoration idを返す（呼び出し側は次回このidを渡してクリア/更新する）
function highlightEditorLine(editor: MonacoEditor, prevIds: string[], line: number): string[] {
  return editor.deltaDecorations(prevIds, [{
    range: new monaco.Range(line, 1, line, 1),
    options: { isWholeLine: true, className: "exec-line-highlight" },
  }]);
}
function clearEditorHighlight(editor: MonacoEditor, prevIds: string[]): string[] {
  return editor.deltaDecorations(prevIds, []);
}

// ── メインメニュー ──────────────────────────────────────────────────

// メインメニュー由来の画面（menu/char-select/shop/lesson/canvas-root）はどれか1つだけを表示する
function hideAllTopScreens(): void {
  canvasRoot.classList.add("hidden");
  document.getElementById("menu-screen")!.classList.add("hidden");
  document.getElementById("char-select-screen")!.classList.add("hidden");
  document.getElementById("shop-screen")!.classList.add("hidden");
  document.getElementById("lesson-screen")!.classList.add("hidden");
  document.getElementById("map-screen")!.classList.add("hidden");
  document.getElementById("package-manager-screen")!.classList.add("hidden");
  document.getElementById("event-screen")!.classList.add("hidden");
}

function showMenuScreen(): void {
  hideAllTopScreens();
  document.getElementById("menu-screen")!.classList.remove("hidden");
}

function showCharSelectScreen(): void {
  hideAllTopScreens();
  document.getElementById("char-select-screen")!.classList.remove("hidden");
}

function updateShopByteLabel(): void {
  const el = document.getElementById("shop-byte-label");
  if (el) el.textContent = `💾 ${loadTotalBytes()}`;
}

function showShopScreen(): void {
  hideAllTopScreens();
  renderShopLessonList();
  renderShopUnlockList();
  updateShopByteLabel();
  document.getElementById("shop-screen")!.classList.remove("hidden");
}

function showLessonScreen(): void {
  hideAllTopScreens();
  renderLessonListInto("lesson-screen-body");
  document.getElementById("lesson-screen")!.classList.remove("hidden");
}

function showGameScreen(): void {
  hideAllTopScreens();
  canvasRoot.classList.remove("hidden");
  // 表示直後は canvasRoot がまだ非表示だった間の offsetHeight(=0) を引きずっているため、
  // 見えるようになった直後に実サイズへ再同期する
  requestAnimationFrame(() => {
    entries.forEach(e => e.resyncLayout());
    daemonEditor?.layout();
  });
}

// ── マップ画面 ────────────────────────────────────────────────────

const NODE_TYPE_EMOJI: Record<NodeType, string> = { battle: "⚔", shop: "📦", event: "❓" };
const NODE_TYPE_LABEL: Record<NodeType, string> = { battle: "戦闘", shop: "パッケージ\nマネージャ", event: "割り込み" };

function reachableNodeIds(): Set<string> {
  if (!runMap) return new Set();
  if (runCurrentNodeId === null) {
    return new Set(runMap.floors[0].map(n => n.id));
  }
  const current = findNode(runMap, runCurrentNodeId);
  return new Set(current?.connections ?? []);
}

function enterNode(node: MapNode): void {
  if (!reachableNodeIds().has(node.id)) return;
  runCurrentNodeId = node.id;
  if (node.type === "battle") {
    currentStageIndex = node.stageIndex!;
    showGameScreen();
    startBattle();
  } else if (node.type === "shop") {
    showPackageManagerScreen();
  } else {
    showEventScreen();
  }
}

function showMapScreen(): void {
  hideAllTopScreens();
  document.getElementById("map-screen")!.classList.remove("hidden");
  renderMapScreen();
}

function renderMapScreen(): void {
  const el = document.getElementById("map-screen")!;
  if (!runMap) { el.innerHTML = ""; return; }

  const reachable = reachableNodeIds();
  const floorsHtml = runMap.floors.map((floor, floorIdx) => {
    const nodesHtml = floor.map(node => {
      const isCurrent   = node.id === runCurrentNodeId;
      const isReachable = reachable.has(node.id);
      const isVisited   = !isCurrent && !isReachable && node.floor <= (findNode(runMap!, runCurrentNodeId ?? "")?.floor ?? -1);
      const cls = ["map-node"];
      if (isCurrent) cls.push("map-node-current");
      else if (isReachable) cls.push("map-node-reachable");
      else if (isVisited) cls.push("map-node-visited");
      const label = floorIdx === runMap!.floors.length - 1 ? "ボス" : NODE_TYPE_LABEL[node.type];
      return `
        <div class="${cls.join(" ")}" data-node-id="${node.id}">
          <span class="map-node-emoji">${NODE_TYPE_EMOJI[node.type]}</span>
          <span>${label}</span>
        </div>
      `;
    }).join("");
    return `<div class="map-floor-row" data-floor="${floorIdx}">${nodesHtml}</div>`;
  }).join("");

  el.innerHTML = `
    <div class="char-select-title">マップ</div>
    <div class="map-floors">
      <svg class="map-connections-svg" id="map-connections-svg"></svg>
      ${floorsHtml}
    </div>
    <button class="char-back-btn" id="map-home-btn">🏠 メインメニューへ</button>
  `;

  el.querySelectorAll<HTMLElement>(".map-node.map-node-reachable").forEach(elNode => {
    elNode.addEventListener("click", () => {
      const id = elNode.dataset.nodeId!;
      const node = findNode(runMap!, id);
      if (node) enterNode(node);
    });
  });
  document.getElementById("map-home-btn")!.addEventListener("click", showMenuScreen);

  renderMapConnections();
}

// マップのノード間を線で結ぶ（DOM配置後の実座標から算出するため、renderMapScreen()の最後に呼ぶ）
function renderMapConnections(): void {
  if (!runMap) return;
  const svg = document.getElementById("map-connections-svg") as unknown as SVGSVGElement | null;
  const container = document.querySelector(".map-floors") as HTMLElement | null;
  if (!svg || !container) return;

  const containerRect = container.getBoundingClientRect();
  svg.setAttribute("width", String(container.scrollWidth));
  svg.setAttribute("height", String(container.scrollHeight));

  const center = (id: string): { x: number; y: number } | null => {
    const nodeEl = container.querySelector(`[data-node-id="${id}"]`) as HTMLElement | null;
    if (!nodeEl) return null;
    const r = nodeEl.getBoundingClientRect();
    return { x: r.left + r.width / 2 - containerRect.left, y: r.top + r.height / 2 - containerRect.top };
  };

  const reachable = reachableNodeIds();
  const lines: string[] = [];
  for (const floor of runMap.floors) {
    for (const node of floor) {
      const from = center(node.id);
      if (!from) continue;
      for (const targetId of node.connections) {
        const to = center(targetId);
        if (!to) continue;
        // 現在地から実際に進める接続だけ強調表示する
        const isActive = node.id === runCurrentNodeId && reachable.has(targetId);
        const cls = isActive ? "map-connection-line map-connection-active" : "map-connection-line";
        lines.push(`<line x1="${from.x}" y1="${from.y}" x2="${to.x}" y2="${to.y}" class="${cls}" />`);
      }
    }
  }
  svg.innerHTML = lines.join("");
}

// ── パッケージマネージャ画面 ──────────────────────────────────────

const PM_INSTALL_PRICE: Record<string, number> = { common: 3000, uncommon: 5000, rare: 8000 };
const PM_DEAD_CODE_PRICE = 4500;
const PM_REFACTOR_PRICE  = 4000;
const PM_PLUGIN_PRICE    = 6000;

let shopOffersForNodeId: string | null = null;
let shopInstallOffers: CardId[] = [];

function pickInstallOffers(char: CharacterDef): CardId[] {
  const pickOne = (): CardId | null => {
    const r = Math.random();
    let pool: CardId[];
    if (r < 0.7) pool = char.cardPool.common;
    else if (r < 0.9) pool = char.cardPool.uncommon;
    else pool = char.cardPool.rare;
    if (pool.length === 0) pool = char.cardPool.common;
    return pool[Math.floor(Math.random() * pool.length)] ?? null;
  };
  const offers: CardId[] = [];
  for (let i = 0; i < 6; i++) {
    const picked = pickOne();
    if (picked) offers.push(picked);
  }
  return offers;
}

// リファクタリングの対象: スターター・Common・Uncommon・Rare（Fatalは対象外）
function isRefactorEligible(id: CardId): boolean {
  const def = CARDS[id];
  return !!def && def.rarity !== "fatal";
}

function showPackageManagerScreen(): void {
  hideAllTopScreens();
  if (shopOffersForNodeId !== runCurrentNodeId) {
    shopOffersForNodeId = runCurrentNodeId;
    shopInstallOffers = pickInstallOffers(selectedCharacter);
  }
  renderPackageManagerScreen();
  document.getElementById("package-manager-screen")!.classList.remove("hidden");
}

function renderPackageManagerScreen(): void {
  const el = document.getElementById("package-manager-screen")!;
  el.innerHTML = `
    <span class="cash-label shop-byte-label">💰 ${runCash}</span>
    <div class="char-select-title">📦 パッケージマネージャ</div>

    <div class="shop-section-label">インストール（カード購入）</div>
    <div id="pm-install-list" class="shop-lesson-list"></div>

    <div class="shop-section-label">デッドコード削除（カード除去・${PM_DEAD_CODE_PRICE}）</div>
    <div id="pm-remove-list" class="shop-lesson-list"></div>

    <div class="shop-section-label">リファクタリング（カード強化・${PM_REFACTOR_PRICE}）</div>
    <div id="pm-refactor-list" class="shop-lesson-list"></div>

    <div class="shop-section-label">プラグイン購入（${PM_PLUGIN_PRICE}）</div>
    <div id="pm-plugin-list" class="shop-lesson-list"></div>

    <button class="char-back-btn" id="pm-back-btn">← マップに戻る</button>
  `;

  // インストール
  const installEl = document.getElementById("pm-install-list")!;
  shopInstallOffers.forEach((id, idx) => {
    const def = CARDS[id];
    if (!def) return;
    const price = PM_INSTALL_PRICE[def.rarity] ?? PM_INSTALL_PRICE.common;
    const row = document.createElement("div");
    row.className = "shop-lesson-row";
    row.dataset.rarity = def.rarity;
    row.innerHTML = `
      <div class="shop-lesson-info">
        <div class="shop-lesson-title-row">
          <span class="rarity-badge rarity-${def.rarity}" title="${def.rarity}"></span>
          <span class="shop-lesson-title">${def.signature}</span>
        </div>
        <span class="shop-lesson-req">${def.description}</span>
      </div>
      <div class="shop-lesson-actions">
        <button class="widget-btn primary" ${runCash < price ? "disabled" : ""}>💰 ${price} で購入</button>
      </div>
    `;
    row.querySelector("button")!.addEventListener("click", () => {
      if (!trySpendCash(price)) return;
      deckCards.push(id);
      appendLog(`📦 インストール: 「${def.signature}」をデッキに追加`, "sys");
      shopInstallOffers.splice(idx, 1);
      renderPackageManagerScreen();
    });
    installEl.appendChild(row);
  });
  if (shopInstallOffers.length === 0) {
    installEl.innerHTML = `<div class="shop-locked-note">在庫がありません</div>`;
  }

  // デッドコード削除
  const removeEl = document.getElementById("pm-remove-list")!;
  const uniqueDeckIds = [...new Set(deckCards)];
  for (const id of uniqueDeckIds) {
    const def = CARDS[id];
    if (!def) continue;
    const count = deckCards.filter(c => c === id).length;
    const row = document.createElement("div");
    row.className = "shop-lesson-row";
    row.dataset.rarity = def.rarity;
    row.innerHTML = `
      <div class="shop-lesson-info">
        <div class="shop-lesson-title-row">
          <span class="rarity-badge rarity-${def.rarity}" title="${def.rarity}"></span>
          <span class="shop-lesson-title">${def.signature} ×${count}</span>
        </div>
        <span class="shop-lesson-req">${def.description}</span>
      </div>
      <div class="shop-lesson-actions">
        <button class="widget-btn danger" ${runCash < PM_DEAD_CODE_PRICE ? "disabled" : ""}>🗑 ${PM_DEAD_CODE_PRICE} で削除</button>
      </div>
    `;
    row.querySelector("button")!.addEventListener("click", () => {
      if (!trySpendCash(PM_DEAD_CODE_PRICE)) return;
      const idx = deckCards.indexOf(id);
      if (idx !== -1) deckCards.splice(idx, 1);
      appendLog(`🗑 デッドコード削除: 「${def.signature}」をデッキから削除`, "sys");
      renderPackageManagerScreen();
    });
    removeEl.appendChild(row);
  }
  if (uniqueDeckIds.length === 0) {
    removeEl.innerHTML = `<div class="shop-locked-note">対象のカードがありません</div>`;
  }

  // リファクタリング
  const refactorEl = document.getElementById("pm-refactor-list")!;
  const refactorCandidates = uniqueDeckIds.filter(id => isRefactorEligible(id) && !runUpgradedCardIds.includes(id));
  for (const id of refactorCandidates) {
    const def = CARDS[id];
    if (!def) continue;
    const upgradedDesc = CARD_UPGRADE_DESCRIPTIONS[id];
    const row = document.createElement("div");
    row.className = "shop-lesson-row refactor-row";
    row.dataset.rarity = def.rarity;
    row.innerHTML = `
      <div class="shop-lesson-main">
        <div class="shop-lesson-info">
          <span class="rarity-badge rarity-${def.rarity}" title="${def.rarity}"></span>
          <span class="shop-lesson-title">${def.signature}</span>
          <span class="shop-lesson-req">${def.description}</span>
        </div>
        <div class="shop-lesson-actions">
          ${upgradedDesc ? `<button class="widget-btn refactor-preview-toggle">🔍 強化後を見る</button>` : ""}
          <button class="widget-btn primary" ${runCash < PM_REFACTOR_PRICE ? "disabled" : ""}>🔧 ${PM_REFACTOR_PRICE} で強化</button>
        </div>
      </div>
      ${upgradedDesc ? `<div class="refactor-preview hidden"><span class="refactor-preview-label">🔧 強化後</span><span class="refactor-preview-desc">${upgradedDesc}</span></div>` : ""}
    `;
    const previewToggle = row.querySelector(".refactor-preview-toggle");
    const previewPanel = row.querySelector(".refactor-preview");
    previewToggle?.addEventListener("click", () => {
      previewPanel?.classList.toggle("hidden");
      previewToggle.textContent = previewPanel?.classList.contains("hidden") ? "🔍 強化後を見る" : "🔼 閉じる";
    });
    row.querySelector("button.primary")!.addEventListener("click", () => {
      if (!trySpendCash(PM_REFACTOR_PRICE)) return;
      runUpgradedCardIds.push(id);
      appendLog(`🔧 リファクタリング: 「${def.signature}」を強化`, "sys");
      renderPackageManagerScreen();
    });
    refactorEl.appendChild(row);
  }
  if (refactorCandidates.length === 0) {
    refactorEl.innerHTML = `<div class="shop-locked-note">対象のカードがありません</div>`;
  }

  // プラグイン購入
  const pluginEl = document.getElementById("pm-plugin-list")!;
  const availablePlugins = PLUGINS.filter(p => !runActivePluginIds.includes(p.id));
  for (const plugin of availablePlugins) {
    const row = document.createElement("div");
    row.className = "shop-lesson-row";
    row.innerHTML = `
      <div class="shop-lesson-info">
        <span class="shop-lesson-title">${plugin.name}</span>
        <span class="shop-lesson-req">${plugin.description}</span>
      </div>
      <div class="shop-lesson-actions">
        <button class="widget-btn primary" ${runCash < PM_PLUGIN_PRICE ? "disabled" : ""}>🔌 ${PM_PLUGIN_PRICE} で購入</button>
      </div>
    `;
    row.querySelector("button")!.addEventListener("click", () => {
      if (!trySpendCash(PM_PLUGIN_PRICE)) return;
      grantPlugin(plugin.id);
      appendLog(`🔌 プラグイン購入: 「${plugin.name}」`, "sys");
      renderPackageManagerScreen();
    });
    pluginEl.appendChild(row);
  }
  if (availablePlugins.length === 0) {
    pluginEl.innerHTML = `<div class="shop-locked-note">購入済みのプラグインしかありません</div>`;
  }

  document.getElementById("pm-back-btn")!.addEventListener("click", showMapScreen);
}

// ── 割り込み（イベント）画面 ──────────────────────────────────────

function applyEventEffect(effect: EventOutcomeEffect): string {
  switch (effect.kind) {
    case "gainCash": {
      runCash += effect.amount;
      updateCashLabel();
      return `キャッシュ +${effect.amount}`;
    }
    case "loseCash": {
      runCash = Math.max(0, runCash - effect.amount);
      updateCashLabel();
      return `キャッシュ -${effect.amount}`;
    }
    case "gainPlugin": {
      const candidates = PLUGINS.filter(p => !runActivePluginIds.includes(p.id));
      if (candidates.length === 0) {
        runCash += 1000;
        updateCashLabel();
        return "プラグインは全て所持済みのため、代わりにキャッシュ+1000";
      }
      const picked = candidates[Math.floor(Math.random() * candidates.length)];
      grantPlugin(picked.id);
      return `プラグイン「${picked.name}」を入手`;
    }
    case "loseHpPercent": {
      const dmg = Math.floor(PLAYER_MAX_HP * (effect.percent / 100));
      runPlayerHp = Math.max(1, runPlayerHp - dmg);
      return `HP -${dmg}`;
    }
    case "refactorRandomCard": {
      const candidates = [...new Set(deckCards)].filter(id => isRefactorEligible(id) && !runUpgradedCardIds.includes(id));
      if (candidates.length === 0) return "強化できるカードがありませんでした";
      const picked = candidates[Math.floor(Math.random() * candidates.length)];
      runUpgradedCardIds.push(picked);
      return `「${CARDS[picked]?.signature ?? picked}」を無料でリファクタリング`;
    }
    case "nextBattleEnergyPenalty":
      pendingNextBattleEnergyPenalty = effect.amount;
      return `次の戦闘のみMain Clock初期値-${effect.amount}`;
    case "nextBattleEnemyIntentBoost":
      pendingNextBattleIntentBoost = true;
      return "次の戦闘の敵の最初の意図が強化される";
    case "none":
      return "何も起きなかった";
  }
}

function showEventScreen(): void {
  hideAllTopScreens();
  renderEventScreen();
  document.getElementById("event-screen")!.classList.remove("hidden");
}

function renderEventScreen(): void {
  const el = document.getElementById("event-screen")!;
  const node = runMap ? findNode(runMap, runCurrentNodeId ?? "") : undefined;
  const def = node?.eventId ? getEvent(node.eventId) : undefined;
  if (!def) { el.innerHTML = ""; return; }

  el.innerHTML = `
    <div class="char-select-title">❓ ${def.title}</div>
    <div class="shop-lesson-list" style="max-width:520px; text-align:center; color:var(--muted);">${def.description}</div>
    <div id="event-choices" class="shop-lesson-list"></div>
  `;

  const choicesEl = document.getElementById("event-choices")!;
  def.choices.forEach((choice, idx) => {
    // キャッシュを支払う選択肢は、所持キャッシュが足りなければ選べない
    const cost = Math.max(...choice.outcomes.map(o =>
      o.effects.reduce((sum, e) => sum + (e.kind === "loseCash" ? e.amount : 0), 0)));
    const short = runCash < cost;
    const row = document.createElement("div");
    row.className = "shop-lesson-row";
    row.innerHTML = `
      <div class="shop-lesson-info">
        <span class="shop-lesson-title">${choice.label}</span>
        <span class="shop-lesson-req">${choice.hint}</span>
      </div>
      <div class="shop-lesson-actions">
        <button class="widget-btn primary" data-choice="${idx}" ${short ? "disabled" : ""}>${short ? "キャッシュ不足" : "選ぶ"}</button>
      </div>
    `;
    choicesEl.appendChild(row);
  });

  choicesEl.querySelectorAll<HTMLButtonElement>("button[data-choice]").forEach(btn => {
    btn.addEventListener("click", () => {
      const choice = def.choices[Number(btn.dataset.choice)];
      const outcome = rollOutcome(choice);
      const results = outcome.effects.map(applyEventEffect);
      choicesEl.innerHTML = `
        <div class="shop-lesson-row" style="justify-content:center;">
          <div class="shop-lesson-info" style="text-align:center;">
            <span class="shop-lesson-title">${results.join(" / ")}</span>
          </div>
        </div>
        <button class="char-back-btn" id="event-continue-btn">→ マップに戻る</button>
      `;
      document.getElementById("event-continue-btn")!.addEventListener("click", showMapScreen);
    });
  });
}

function buildMenuScreen(): void {
  const el = document.getElementById("menu-screen")!;
  el.innerHTML = `
    <div class="menu-title">RuntimeRogue</div>
    <div class="menu-subtitle">JavaScriptを書いて敵を倒せ</div>
    <button class="menu-btn" id="menu-play-btn">プレイ →</button>
    <button class="char-stats-btn" id="menu-stats-btn">📊 プレイ履歴</button>
    <button class="char-stats-btn" id="menu-shop-btn">🛒 ショップ</button>
    <button class="char-stats-btn" id="menu-lesson-list-btn">📚 レッスン一覧</button>
  `;
  document.getElementById("menu-play-btn")!.addEventListener("click", showCharSelectScreen);
  document.getElementById("menu-stats-btn")!.addEventListener("click", showStatsModal);
  document.getElementById("menu-shop-btn")!.addEventListener("click", showShopScreen);
  document.getElementById("menu-lesson-list-btn")!.addEventListener("click", showLessonScreen);
}

function buildCharSelectScreen(): void {
  const el = document.getElementById("char-select-screen")!;
  el.innerHTML = `
    <div class="char-select-title">キャラクターを選択</div>
    <button class="char-tutorial-btn" id="char-tutorial-btn">📘 チュートリアル</button>
    <button class="char-tutorial-btn" id="char-preset-btn">🧩 エディタプリセット</button>
    <div class="char-grid" id="char-grid"></div>
    <button class="char-back-btn" id="char-back-btn">← 戻る</button>
  `;

  document.getElementById("char-tutorial-btn")!.addEventListener("click", () => {
    showGameScreen();
    startTutorial();
  });

  document.getElementById("char-preset-btn")!.addEventListener("click", showPresetModal);

  const grid = document.getElementById("char-grid")!;
  for (const char of CHARACTERS) {
    const card = document.createElement("div");
    card.className = "char-card" + (char.available ? "" : " char-locked");
    card.innerHTML = `
      <div class="char-emoji">${char.emoji}</div>
      <div class="char-name">${char.name}</div>
      <div class="char-hp">HP: ${char.hp}</div>
      <div class="char-concept">${char.concept}</div>
      ${!char.available ? '<div class="char-locked-label">準備中</div>' : ""}
    `;
    if (char.available) {
      card.addEventListener("click", () => {
        selectedCharacter = char;
        PLAYER_MAX_HP = char.hp;
        startGame(char.id);
      });
    }
    grid.appendChild(card);
  }

  document.getElementById("char-back-btn")!.addEventListener("click", showMenuScreen);
}

// ── ゲーム開始（フルリセット） ──────────────────────────────────────

function startGame(characterId: string): void {
  const char = getCharacter(characterId);
  selectedCharacter = char;
  PLAYER_MAX_HP = char.hp;

  deckCards         = [...char.starterDeck];
  runPlayerHp       = PLAYER_MAX_HP;
  currentStageIndex = 0;
  runStartTime      = Date.now();
  runCash           = 0;
  runByteEarned     = 0;
  runActivePluginIds = [];
  runUpgradedCardIds = [];
  runMap            = generateMap(EVENTS.map(e => e.id));
  runCurrentNodeId  = null;
  resetRunLog();
  updateCashLabel();
  hideOverlay();
  closeRewardModal();
  clearLog();
  clearConsoleLog();

  // エラー表示のクリアのみ（エディタはリセットしない）
  entries.forEach(e => { e.errorEl.textContent = ""; });

  showMapScreen();
}

// ── チュートリアル ──────────────────────────────────────────────────

function setTutorialUIVisible(visible: boolean): void {
  const unlockBtn = document.getElementById("unlock-panel-btn");
  if (unlockBtn) unlockBtn.style.display = visible ? "" : "none";
  if (!visible) document.getElementById("unlock-panel")?.classList.add("hidden");
  const devBattleBtn = document.getElementById("dev-battle-btn");
  if (devBattleBtn) devBattleBtn.style.display = visible ? "" : "none";
  if (!visible) document.getElementById("dev-battle-panel")?.classList.add("hidden");
  const refBtn = document.getElementById("ref-btn");
  if (refBtn) refBtn.style.display = visible ? "" : "none";
  const addMainBtn = document.getElementById("add-main-btn");
  if (addMainBtn) addMainBtn.style.display = visible ? "" : "none";
  const presetBtn = document.getElementById("editor-preset-btn");
  if (presetBtn) presetBtn.style.display = visible ? "" : "none";
  // 「ターン終了」ボタンはチュートリアル中も常に表示する（複数ターンかかるステージで
  // 手詰まりにならないよう、endTurn()未アンロックでも手動で次ターンへ進められるようにする）

  // Daemonはチュートリアルで教えるまでUI自体を隠す
  const daemonWidget = document.getElementById("w-daemon");
  if (daemonWidget) daemonWidget.style.display = visible ? "" : "none";
}

// ごく簡易なMarkdown→HTML変換。```lang フェンスはMonacoのcolorizeでシンタックスハイライトする。
async function renderMarkdown(md: string): Promise<string> {
  const codeBlockRegex = /```(\w+)?\n([\s\S]*?)```/g;
  const parts: Array<{ type: "text" | "code"; content: string; lang?: string }> = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = codeBlockRegex.exec(md))) {
    if (match.index > lastIndex) parts.push({ type: "text", content: md.slice(lastIndex, match.index) });
    parts.push({ type: "code", content: match[2].replace(/\n$/, ""), lang: match[1] || "javascript" });
    lastIndex = codeBlockRegex.lastIndex;
  }
  if (lastIndex < md.length) parts.push({ type: "text", content: md.slice(lastIndex) });

  const htmlParts: string[] = [];
  for (const part of parts) {
    if (part.type === "code") {
      const highlighted = await colorizeCode(part.content, part.lang);
      htmlParts.push(`<pre class="tutorial-code">${highlighted}</pre>`);
    } else {
      const escaped = part.content
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const withInlineCode = escaped.replace(/`([^`]+)`/g, "<code>$1</code>");
      const withBold       = withInlineCode.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      const paragraphs = withBold
        .split(/\n\n+/)
        .filter(p => p.trim())
        .map(p => `<p>${p.replace(/\n/g, "<br>")}</p>`)
        .join("");
      htmlParts.push(paragraphs);
    }
  }
  return htmlParts.join("");
}

let tutorialWidgetEl: HTMLElement | null = null;

function removeTutorialWidget(): void {
  tutorialWidgetEl?.remove();
  tutorialWidgetEl = null;
}

function buildTutorialWidget(): void {
  removeTutorialWidget();
  const { widget } = createWidget("tutorial-widget", "📘 TUTORIAL", 20, 560, 380, `
    <div id="tutorial-widget-body" class="tutorial-widget-body"></div>
  `);
  widget.classList.add("tutorial-widget");
  setupResize(widget, (_w, h) => {
    const body = document.getElementById("tutorial-widget-body");
    if (body) body.style.height = `${Math.max(60, h - 56)}px`;
  });
  tutorialWidgetEl = widget;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function updateTutorialWidget(): Promise<void> {
  const bodyEl = document.getElementById("tutorial-widget-body");
  if (!bodyEl) return;
  const step = TUTORIAL_STEPS[tutorialStepIndex];
  const header =
    `<div class="tutorial-widget-title">${tutorialStepIndex + 1} / ${TUTORIAL_STEPS.length}: ${step.stage.name}</div>` +
    `<h3 class="tutorial-heading">${escapeHtml(step.title)}</h3>`;
  bodyEl.innerHTML = header + await renderMarkdown(step.tip);
}

// followUp（ヒント）専用の常駐ウィジェット。元のtipを表示する📘 TUTORIALとは別に、
// エラー発生時にもう1枚出現し、両方を見比べられるようにする。次のステップに進むと消える。
let tutorialHintWidgetEl: HTMLElement | null = null;

function removeTutorialHintWidget(): void {
  tutorialHintWidgetEl?.remove();
  tutorialHintWidgetEl = null;
}

async function showTutorialHintWidget(tip: string): Promise<void> {
  removeTutorialHintWidget();
  const { widget } = createWidget("tutorial-hint-widget", "💡 HINT", 610, 560, 380, `
    <div id="tutorial-hint-widget-body" class="tutorial-widget-body"></div>
  `);
  widget.classList.add("tutorial-widget");
  setupResize(widget, (_w, h) => {
    const body = document.getElementById("tutorial-hint-widget-body");
    if (body) body.style.height = `${Math.max(60, h - 56)}px`;
  });
  tutorialHintWidgetEl = widget;
  document.getElementById("tutorial-hint-widget-body")!.innerHTML = await renderMarkdown(tip);
}

async function showTutorialTipModal(): Promise<void> {
  const step = TUTORIAL_STEPS[tutorialStepIndex];
  removeTutorialHintWidget(); // 新しいステップに入るので、前のステップのヒントは消す

  document.getElementById("tutorial-modal-title")!.textContent =
    `📘 チュートリアル ${tutorialStepIndex + 1} / ${TUTORIAL_STEPS.length}: ${step.stage.name}`;
  const modalBody = document.getElementById("tutorial-modal-body")!;
  modalBody.innerHTML =
    `<h3 class="tutorial-heading">${escapeHtml(step.title)}</h3>` + await renderMarkdown(step.tip);
  document.getElementById("tutorial-modal")!.classList.remove("hidden");
  updateTutorialWidget();

  const startBtn = document.getElementById("tutorial-start-btn")!;
  startBtn.textContent = "はじめる →";
  startBtn.onclick = () => {
    document.getElementById("tutorial-modal")!.classList.add("hidden");
    if (step.daemonEnabled) {
      const daemonWidget = document.getElementById("w-daemon");
      if (daemonWidget) daemonWidget.style.display = "";
      setCode(daemonEditor, ""); // 過去のセッションの書きかけコードが残っていないよう空にする
    }
    deckCards = [...step.deck];
    startBattle();
  };
}

// バトル中にエラーが起きた際、少し待ってからヒントをポップアップ＋専用の常駐ウィジェットに表示する。
// 元のtipを表示する📘 TUTORIALウィジェットはそのまま残り、両方を見比べられる。
// バトルは中断しない（プレイヤーはそのままコードを直して再RUNできる）。
async function showTutorialFollowUp(tip: string): Promise<void> {
  const id = battleId;
  await sleep(1200);
  if (id !== battleId) return;
  document.getElementById("tutorial-modal-title")!.textContent = "📘 ヒント";
  document.getElementById("tutorial-modal-body")!.innerHTML = await renderMarkdown(tip);
  document.getElementById("tutorial-modal")!.classList.remove("hidden");
  showTutorialHintWidget(tip);

  const startBtn = document.getElementById("tutorial-start-btn")!;
  startBtn.textContent = "わかった";
  startBtn.onclick = () => {
    document.getElementById("tutorial-modal")!.classList.add("hidden");
    startBtn.textContent = "はじめる →";
  };
}

// ── ウィンドウ配置（チュートリアルは初期配置から始め、終了後に元の配置へ戻す） ──
// エディタは別管理（作り直し・保存）なので、ここでは固定の6枚だけを扱う
const LAYOUT_WIDGET_IDS = ["w-enemy", "w-player", "w-log", "w-deck", "w-console", "w-daemon"];
type WidgetLayout = Record<string, { left: string; top: string; width: string; height: string }>;

function captureWidgetLayout(): WidgetLayout {
  const layout: WidgetLayout = {};
  for (const id of LAYOUT_WIDGET_IDS) {
    const w = document.getElementById(id);
    if (w) layout[id] = { left: w.style.left, top: w.style.top, width: w.style.width, height: w.style.height };
  }
  return layout;
}

function applyWidgetLayout(layout: WidgetLayout): void {
  for (const [id, s] of Object.entries(layout)) {
    const w = document.getElementById(id);
    if (!w) continue;
    w.style.left = s.left;
    w.style.top = s.top;
    w.style.width = s.width;
    w.style.height = s.height;
  }
  daemonEditor?.layout();
}

let defaultWidgetLayout: WidgetLayout = {}; // 起動直後（利用者が動かす前）の配置。作成後に記録する
let layoutBeforeTutorial: WidgetLayout | null = null;

function startTutorial(): void {
  layoutBeforeTutorial = captureWidgetLayout();
  applyWidgetLayout(defaultWidgetLayout);
  tutorialMode      = true;
  tutorialStepIndex = 0;
  activeStages      = TUTORIAL_STEPS.map(s => s.stage);
  devUnlocks        = { ...TUTORIAL_INITIAL_UNLOCKS };

  const char = getCharacter("loopRunner");
  selectedCharacter = char;
  PLAYER_MAX_HP     = char.hp;
  runPlayerHp       = PLAYER_MAX_HP;
  currentStageIndex = 0;
  // 前のランのキャッシュを持ち込まない（チュートリアルでは通貨を扱わない）
  runCash           = 0;
  // 前のランのリファクタリング・プラグイン・次の戦闘限定の効果も持ち込まない
  runUpgradedCardIds = [];
  runActivePluginIds = [];
  pendingNextBattleEnergyPenalty = null;
  pendingNextBattleIntentBoost   = false;
  updateCashLabel();

  hideOverlay();
  closeRewardModal();
  clearLog();
  clearConsoleLog();

  clearAllEditors();
  addEditor("editor #1", "", 690, 20, "main");

  setTutorialUIVisible(false);
  buildTutorialWidget();
  showTutorialTipModal();
}

function endTutorialAndReturn(): void {
  tutorialMode = false;
  activeStages = STAGES;
  devUnlocks   = computeUnlocksFromPurchases();
  setTutorialUIVisible(true);
  removeTutorialWidget();
  removeTutorialHintWidget();
  clearAllEditors();
  restoreEditorsFromStorage();
  if (layoutBeforeTutorial) {
    applyWidgetLayout(layoutBeforeTutorial); // チュートリアル前の配置に戻す
    layoutBeforeTutorial = null;
  }
  // ステップ7で空にしたDaemonも、開始前の保存内容に戻す（戻さないと、次に編集したときに保存内容が上書きされる）
  setCode(daemonEditor, loadDaemonCode() ?? "");
  showCharSelectScreen();
}

// ── バトル開始（ステージ切り替えでも呼ばれる） ─────────────────────

function describeGimmick(g: StageGimmick): string {
  switch (g.kind) {
    case "overkill":
      return `過負荷反撃: 1ターンの合計与ダメージが${g.threshold}以上になると、次の敵の行動が${g.multiplier}倍に強化される`;
    case "monotony":
      return `単眼看破: 同じ関数を${g.streakThreshold}回連続で呼ぶと、敵が即座にブロック+${g.blockGain}を得る`;
    case "overguard":
      return `装甲貫通: ターン終了時に自分のブロックが${g.threshold}以上残っていると、次の敵攻撃はブロックを無視する`;
    case "overcastSeal":
      return `詠唱封印: コンボ数が${g.comboThreshold}に達すると、そのターン中はコンボが増加しなくなる`;
    case "burstSpike":
      return `禁忌の一撃: 1回のカード呼び出しで${g.threshold}以上のダメージを与えると、次の敵の行動が${g.multiplier}倍に強化される`;
    case "imbalance":
      return `見切りの一撃: コンボ数が${g.threshold}に達した状態からさらに増やすたび、${g.damage}ダメージを受ける`;
    case "enrage":
      return `覚醒: ${g.turnThreshold}ターンを超えると、以降は敵の行動が徐々に強化され、コンボ増加量も減っていく`;
  }
}

function describeStoredValueGimmick(g: StoredValueGimmick): string {
  switch (g.kind) {
    case "cap":
      return `上限キャップ: 変数が${g.threshold}を超えると、超過分は即座に切り捨てられる`;
    case "absorb":
      return `被弾時吸収: 敵の攻撃行動のたび、変数の${Math.round(g.percent * 100)}%を奪われる`;
    case "decay":
      return `ガベージコレクション: release系(release/compact/bigRelease)を${g.staleThreshold}ターン使わないと、以降毎ターン変数が${Math.round(g.decayRate * 100)}%ずつ減衰し続ける`;
  }
}

function describeWeaknessGimmick(g: WeaknessGimmick): string {
  switch (g.kind) {
    case "unpatchedBug":
      return `未対応のバグ: 弱点系カードを${g.idleTurns}ターン連続で使わないと、敵HPが${g.healAmount}回復する`;
    case "exceptionImmunity":
      return `例外耐性: 同じターン中に弱点一致が${g.matchThreshold}回発生すると、それ以降は不一致扱いになる`;
    case "defensiveCompile":
      return `防御的コンパイル: ターン終了時に自分のブロックが${g.blockThreshold}以上残っていると、次ターンは弱点系カードが強制的に不一致扱いになる`;
    case "silentCatch":
      return `サイレントキャッチ: 同じ弱点系カードを${g.useThreshold}回使うと、それ以降そのカードは無効化される`;
    case "logBloat":
      return `ログ肥大化: ${g.turnThreshold}ターンを超えると、超過ターンごとにdebug()のログ総数が${g.growthPerTurn}件ずつ増えていく`;
  }
}

function describeRngGimmick(g: RngGimmick): string {
  switch (g.kind) {
    case "streamInterference":
      return `stream干渉: 敵の行動1回につき、seedが${g.extraStepsPerAction}つ余分に進む（seedLock()で無効化可能）`;
    case "seedFreeze":
      return `seed凍結: ${g.interval}ターンごとに${g.freezeDuration}ターンの間、rngSeed()が凍結時点の古い値を返し続ける`;
    case "formulaDrift":
      return `式ドリフト: ${g.turnThreshold}ターンを超えると、超過ターンごとにLCGの乗数が${g.driftPerTurn}ずつ変化する`;
  }
}

async function startBattle(): Promise<void> {
  // 二重クリック等で短時間に複数回呼ばれても、実際の戦闘開始処理は1回しか走らせない
  if (startingBattle) return;
  startingBattle = true;
  try {
    await startBattleInner();
  } finally {
    startingBattle = false;
  }
}

// Bug Injectorの弱点属性は全ステージ共通で毎ターンランダムに再抽選される（worker.ts側のendTurn処理と同じロジック）。
// ここでは戦闘開始時（ターン1）の初期値を決める
function rollWeakness(): { weakness: ErrorType; edgeWeakness: ErrorType } {
  const weakness = ERROR_TYPES[Math.floor(Math.random() * ERROR_TYPES.length)];
  const remaining = ERROR_TYPES.filter(t => t !== weakness);
  const edgeWeakness = remaining[Math.floor(Math.random() * remaining.length)];
  return { weakness, edgeWeakness };
}

// RNG Cracker: 内部seedの戦闘開始時（ターン1）の初期値。以降はworker.ts側のLCGで決定論的に更新される
function rollRngSeed(): number {
  return Math.floor(Math.random() * 233280);
}

// 戦闘画面右上の表示。通常のランはマップ上の階層、チュートリアルはステップ番号を出す
// （currentStageIndexは敵の通し番号なので、通常のランの進行度には使えない）
function stageProgressLabel(isBoss: boolean): string {
  if (tutorialMode) return `STAGE ${currentStageIndex + 1} / ${totalStages()}`;
  if (isBoss) return "BOSS";
  const node = findNode(runMap!, runCurrentNodeId!)!;
  return `FLOOR ${node.floor + 1} / ${runMap!.floors.length}`;
}

async function startBattleInner(): Promise<void> {
  const id = ++battleId;
  const stage = activeStages[currentStageIndex];
  currentIntentIndex = 0;
  let firstIntent = stage.intentPattern[0] ?? { kind: "attack", value: 6 };
  if (pendingNextBattleIntentBoost) {
    firstIntent = { ...firstIntent, value: Math.round(firstIntent.value * 1.5), boosted: true };
    pendingNextBattleIntentBoost = false;
  }

  const bonusMaxEnergy     = pluginBonus("maxEnergy");
  const bonusMaxDaemonCost = pluginBonus("maxDaemonCost");
  const bonusStartBlock    = pluginBonus("startingBlock");
  const bonusComboIncrement = pluginBonus("comboIncrementBonus");
  const bonusExtraDraw     = pluginBonus("extraDrawPerTurn");
  const energyPenalty = pendingNextBattleEnergyPenalty ?? 0;
  pendingNextBattleEnergyPenalty = null;

  state = {
    player: { hp: runPlayerHp, maxHp: PLAYER_MAX_HP, block: bonusStartBlock },
    enemy: {
      hp:         stage.hp,
      maxHp:      stage.hp,
      block:      0,
      vulnerable: 0,
      poison:     0,
      intent:     { ...firstIntent },
      ...rollWeakness(),
    },
    energy:    Math.max(0, MAX_ENERGY + bonusMaxEnergy - energyPenalty),
    maxEnergy: MAX_ENERGY + bonusMaxEnergy,
    turn:      1,
    rebootUsedThisTurn: false,
    comboCount: 0,
    comboIncrement: 1 + bonusComboIncrement,
    asyncAwaitActive: false,
    nextTurnExtraDraws: 0,
    nextTurnExtraEnergy: 0,
    uniqueUsedThisTurn: [],
    costZeroCardIds: [],
    costReductionMap: {},
    cachedCardId: null,
    characterId: selectedCharacter.id,
    daemonCost: MAX_DAEMON_COST + bonusMaxDaemonCost,
    maxDaemonCost: MAX_DAEMON_COST + bonusMaxDaemonCost,
    damageDealtThisTurn: 0,
    sameActionKind: null,
    sameActionStreak: 0,
    maxSingleHitThisTurn: 0,
    storedValue: 0,
    turnsSinceRelease: 0,
    releasedThisTurn: false,
    turnsSinceWeaknessCardUsed: 0,
    usedWeaknessCardThisTurn: false,
    matchedHitsThisTurn: 0,
    weaknessDisabledThisTurn: false,
    weaknessCardUseCount: {},
    rngSeed: rollRngSeed(),
    missStreak: 0,
    seedLockRemaining: 0,
    rngSeedFreezeSnapshot: 0,
    oddsBoostActive: false,
    oddsBoostBonus: 0.2,
    insuranceActive: false,
    lastGambleCardId: null,
    lastGambleAmount: 0,
    upgradedCardIds: [...runUpgradedCardIds],
    devInvincible,
    extraDrawPerTurn: bonusExtraDraw,
    baseComboIncrement: 1 + bonusComboIncrement,
  };
  deck = new Deck([...deckCards]);
  over = false;
  busy = true; // 戦闘開始時Daemon実行が終わるまで操作させない
  setAllRunButtons(false);
  entries.forEach(e => { e.autorun = false; updateAutoBtn(e); });
  updateDaemonDisplay();

  setEnemyName(stage.isBoss ? `👑 ${stage.name}` : stage.name);
  setStageLabel(stageProgressLabel(!!stage.isBoss));
  setDeckCount(deckCards.length);
  setGimmick(stage.gimmick);
  clearLog();
  clearConsoleLog();
  appendLog(`=== ${stage.name} ===`, "sys");
  appendLog(`デッキ: ${deckCards.length} 枚`, "sys");
  if (stage.gimmick) {
    appendLog(`⚙ ギミック: ${describeGimmick(stage.gimmick)}`, "sys");
  }
  if (stage.storedValueGimmick) {
    appendLog(`⚙ ギミック: ${describeStoredValueGimmick(stage.storedValueGimmick)}`, "sys");
  }
  if (stage.weaknessGimmick) {
    appendLog(`⚙ ギミック: ${describeWeaknessGimmick(stage.weaknessGimmick)}`, "sys");
  }
  if (stage.rngGimmick) {
    appendLog(`⚙ ギミック: ${describeRngGimmick(stage.rngGimmick)}`, "sys");
  }
  entries.forEach(e => { e.errorEl.textContent = ""; });

  // 毎ターン開始時に3枚ドロー（1ターン目分をここで実行）。
  // チュートリアルはステップごとに専用デッキ全体を最初から手札に持たせたい（例: Step6は5枚）ため、
  // 通常のHAND_SIZEではなくデッキ全体を引く（2ターン目以降は通常通りHAND_SIZE枚のサイクルに戻る）
  deck.draw(tutorialMode ? deckCards.length : HAND_SIZE);
  appendLog(`─── ターン 1 ───`, "sys");
  render(state, deck);
  await showTurnBanner(1);
  if (id !== battleId) return;

  // 戦闘開始時にもDaemonを1回実行する（デプロイ済みが0枚なら実質何もしない）
  const characterCards = getRunCharacterCards();
  const libraryCode = entries
    .filter(e => e.kind === "library")
    .map(e => getCode(e.editor))
    .filter(c => c.trim())
    .join("\n\n") || undefined;
  const snap = getDeckSnapshot();
  // チュートリアル中はDaemonをまだ教えていないステップでは、コードも実行も無効化する
  const daemonCodeForRun = tutorialDaemonLocked() ? undefined : getCode(daemonEditor);
  const result = await runUserCode(
    "", state, deck.hand, devUnlocks, snap, 10000, libraryCode,
    deck.drawPile, deck.discardPile, characterCards,
    stage.intentPattern, currentIntentIndex,
    daemonCodeForRun, [...deck.deployedCards],
    undefined, !tutorialDaemonLocked(), stage.gimmick, stage.storedValueGimmick, stage.weaknessGimmick, stage.rngGimmick,
    tutorialMode ? deckCards.length : undefined,
  );
  if (id !== battleId) return;
  await processRunResult(result);
}

// 戦闘の途中でメニューに戻るときに呼ぶ。実行、再生、AUTOをすべて止める
function abortBattle(): void {
  battleId++;
  cancelUserCode();
  over = true;
  busy = false;
  startingBattle = false;
  entries.forEach(e => {
    e.autorun = false;
    updateAutoBtn(e);
    e.errorEl.textContent = "";
  });
  setAllRunButtons(false);
  document.getElementById("turn-banner")?.classList.add("hidden");
}


// ── AUTORUN ──────────────────────────────────────────────────────────

function updateAutoBtn(entry: EditorEntry): void {
  if (!entry.autoBtn) return;
  entry.autoBtn.classList.toggle("active", entry.autorun);
  entry.autoBtn.textContent = entry.autorun ? "⏸ AUTO" : "⟳ AUTO";
  applyAutoLock();
}

function toggleAutorun(entry: EditorEntry): void {
  entry.autorun = !entry.autorun;
  updateAutoBtn(entry);
  if (entry.autorun && !busy && !over) {
    onRun(entry);
  }
}

// endTurn() 到達（＝enemyTurn アクションが発生）後、コードが最後まで完走したら
// AUTO が有効な限り同じエディタを自動で再実行し続ける。
function maybeContinueAutorun(entry: EditorEntry): void {
  if (entry.autorun && !over) {
    const id = battleId;
    scaledSleep(250).then(() => {
      // 待っている間にAUTOを止めた、または戦闘が変わった場合は実行しない
      if (id === battleId && entry.autorun) onRun(entry);
    });
  }
}

// ── RUN 結果の共通処理（RUNボタン・手動ターン終了ボタン共通） ─────────

async function processRunResult(result: RunResult, entry?: EditorEntry): Promise<void> {
  const id = battleId;
  appendConsoleLog(result.consoleLogs);

  // インテント位置を同期
  if (result.finalIntentIndex !== undefined) currentIntentIndex = result.finalIntentIndex;

  // Sync hand/drawPile/discardPile from worker result
  if (result.finalHand !== undefined) deck.hand = result.finalHand;
  if (result.finalDrawPile !== undefined) deck.drawPile = result.finalDrawPile;
  if (result.finalDiscardPile !== undefined) deck.discardPile = result.finalDiscardPile;
  if (result.finalDeployedCardIds !== undefined) deck.deployedCards = result.finalDeployedCardIds;

  // Handle disposed cards
  if (result.disposedCardIds) {
    for (const id of result.disposedCardIds) {
      deck.disposeCard(id as CardId);
    }
  }

  let mainLineDecorations: string[] = [];
  let daemonLineDecorations: string[] = [];

  for (const action of result.actions) {
    if (action.kind === "enemyTurn") {
      // 敵ターンのアニメーション
      const text = applyAction(state, action);
      if (action.poisonDmg > 0) {
        appendLog(`☠ 毒 ${action.poisonDmg} ダメージ`, "dmg");
      }
      const isEnemyHeal = action.intent.kind === "block";
      appendLog(`─── ターン ${state.turn} ───`, "sys");
      appendLog(text, isEnemyHeal ? "heal" : "dmg");
      render(state, deck, getDisabledCards());
      updateDaemonDisplay();
      if (state.player.hp > 0 && state.enemy.hp > 0) await showTurnBanner(state.turn);
      await scaledSleep(300);
      if (id !== battleId) return;
      if (state.player.hp <= 0) break;
      continue;
    }

    if (highlightEnabled) {
      const targetEditor = action.viaDaemon ? daemonEditor : entry?.editor;
      if (targetEditor && action.sourceLine !== undefined) {
        if (action.viaDaemon) {
          daemonLineDecorations = highlightEditorLine(targetEditor, daemonLineDecorations, action.sourceLine);
        } else {
          mainLineDecorations = highlightEditorLine(targetEditor, mainLineDecorations, action.sourceLine);
        }
      }
    }

    const text = applyAction(state, action, action.viaDaemon ? "daemon" : "energy");
    const isHeal = action.kind === "heal" || action.kind === "block" ||
                   action.kind === "lrBlock" || action.kind === "reboot" ||
                   action.kind === "patch" || action.kind === "initialize" ||
                   action.kind === "incrementalBlock" ||
                   action.kind === "bufferOverflowProtection" ||
                   action.kind === "overclockBurst";
    appendLog(action.viaDaemon ? `🤖 ${text}` : text, isHeal ? "heal" : "dmg");
    render(state, deck, getDisabledCards(), highlightEnabled ? action.cardId : undefined);
    if (action.viaDaemon) updateDaemonDisplay();
    await scaledSleep(action.viaDaemon ? 60 : 180);
    if (id !== battleId) break; // 中断された場合も、下のハイライト解除は行う
    if (state.enemy.hp <= 0) break;
  }

  // ループ終了後、ハイライトを解除する（次の実行や別カードに引き継がない）
  if (entry?.editor) mainLineDecorations = clearEditorHighlight(entry.editor, mainLineDecorations);
  if (daemonEditor)  daemonLineDecorations = clearEditorHighlight(daemonEditor, daemonLineDecorations);
  if (id !== battleId) return;
  render(state, deck, getDisabledCards());

  // deploy() 等、actions配列を経由しないMain Clock変動を最終的に同期する
  if (result.finalEnergy !== undefined) state.energy = result.finalEnergy;

  // comboCount等の「ターン中持続するメタ状態」はactions配列を経由せずワーカー内でのみ
  // 更新されるため、複数回RUNしても引き継がれるようここで明示的に同期する
  // （Daemon/Main Thread間で共有されるのもこの同期によって成立する）
  if (result.finalState) {
    state.comboCount         = result.finalState.comboCount;
    state.comboIncrement     = result.finalState.comboIncrement;
    state.asyncAwaitActive   = result.finalState.asyncAwaitActive;
    state.uniqueUsedThisTurn = result.finalState.uniqueUsedThisTurn;
    state.costZeroCardIds    = result.finalState.costZeroCardIds;
    state.costReductionMap   = result.finalState.costReductionMap;
    state.cachedCardId       = result.finalState.cachedCardId;
    state.rebootUsedThisTurn = result.finalState.rebootUsedThisTurn;
    state.sameActionKind       = result.finalState.sameActionKind;
    state.sameActionStreak     = result.finalState.sameActionStreak;
    state.maxSingleHitThisTurn = result.finalState.maxSingleHitThisTurn;
    state.storedValue          = result.finalState.storedValue;
    state.turnsSinceRelease    = result.finalState.turnsSinceRelease;
    state.releasedThisTurn     = result.finalState.releasedThisTurn;
    // Bug Injector: weaknessGimmick用の状態も同様にワーカー内でのみ更新されるため同期する
    state.enemy.weakness             = result.finalState.enemy.weakness;
    state.enemy.edgeWeakness         = result.finalState.enemy.edgeWeakness;
    state.turnsSinceWeaknessCardUsed = result.finalState.turnsSinceWeaknessCardUsed;
    state.usedWeaknessCardThisTurn   = result.finalState.usedWeaknessCardThisTurn;
    state.matchedHitsThisTurn        = result.finalState.matchedHitsThisTurn;
    state.weaknessDisabledThisTurn   = result.finalState.weaknessDisabledThisTurn;
    state.weaknessCardUseCount       = result.finalState.weaknessCardUseCount;

    state.rngSeed              = result.finalState.rngSeed;
    state.missStreak           = result.finalState.missStreak;
    state.seedLockRemaining    = result.finalState.seedLockRemaining;
    state.rngSeedFreezeSnapshot = result.finalState.rngSeedFreezeSnapshot;
    state.oddsBoostActive      = result.finalState.oddsBoostActive;
    state.insuranceActive      = result.finalState.insuranceActive;
    state.lastGambleCardId     = result.finalState.lastGambleCardId;
    state.lastGambleAmount     = result.finalState.lastGambleAmount;
  }

  updateDaemonDisplay();

  if (result.error) {
    if (entry) {
      entry.errorEl.textContent = `⚠ ${result.error}`;
      if (entry.autorun) {
        entry.autorun = false;
        updateAutoBtn(entry);
        appendLog("⚠ エラーのため AUTO を停止しました", "err");
      }
    } else {
      appendLog(`⚠ ${result.error}`, "err");
    }
    if (tutorialMode) {
      const followUp = TUTORIAL_STEPS[tutorialStepIndex].followUp;
      // エラーと同時に敵を倒した/やられた場合、1200ms遅延で出るヒントが
      // 後からクリア/敗北モーダルの上に重なって表示されてしまうため、そのケースは出さない
      const stageAlreadyOver =
        result.combatResult === "victory" || result.combatResult === "defeat" ||
        state.enemy.hp <= 0 || state.player.hp <= 0;
      if (followUp && !stageAlreadyOver) showTutorialFollowUp(followUp.tip);
    }
  } else if (result.info) {
    appendLog(result.info, "err");
  }

  render(state, deck, getDisabledCards());

  // 戦闘終了判定
  if (result.combatResult === "victory" || state.enemy.hp <= 0) return finish(true);
  if (result.combatResult === "defeat"  || state.player.hp <= 0) return finish(false);

  if (result.cyclerCalled !== undefined) {
    const cyclerN = result.cyclerCalled;
    busy = false;
    openCyclerModal(cyclerN, [...deck.hand], (toDiscard) => {
      deck.cycleCards(toDiscard, cyclerN);
      const names = toDiscard.length > 0
        ? toDiscard.map(id => CARDS[id]?.signature ?? id).join(", ")
        : "なし";
      appendLog(`cycler: [${names}] を捨てて ${cyclerN}枚 ドロー`, "sys");
      render(state, deck, getDisabledCards());
      restoreButtons();
      if (entry) maybeContinueAutorun(entry);
    });
    return;
  }


  busy = false;
  restoreButtons();
  if (entry && !result.error) maybeContinueAutorun(entry);
}

// ── RUN ────────────────────────────────────────────────────────────

async function onRun(entry: EditorEntry): Promise<void> {
  if (busy || over) return;
  busy = true;
  const id = battleId;
  setAllRunButtons(false);
  entry.errorEl.textContent = "";

  const libraryCode = entries
    .filter(e => e.kind === "library")
    .map(e => getCode(e.editor))
    .filter(c => c.trim())
    .join("\n\n") || undefined;

  const snap         = getDeckSnapshot();
  const characterCards = getRunCharacterCards();
  const stage        = activeStages[currentStageIndex];

  const allowedFns = tutorialMode ? TUTORIAL_STEPS[tutorialStepIndex].allowedFns : undefined;
  // チュートリアル中はDaemonをまだ教えていないステップでは、コードも実行も無効化する
  const daemonCodeForRun = tutorialDaemonLocked() ? undefined : getCode(daemonEditor);

  const result = await runUserCode(
    getCode(entry.editor), state, deck.hand, devUnlocks, snap, 10000, libraryCode,
    deck.drawPile, deck.discardPile, characterCards,
    stage.intentPattern, currentIntentIndex,
    daemonCodeForRun, [...deck.deployedCards],
    allowedFns, false, stage.gimmick, stage.storedValueGimmick, stage.weaknessGimmick, stage.rngGimmick,
    tutorialMode ? deckCards.length : undefined,
  );
  if (id !== battleId) return;
  await processRunResult(result, entry);
}

// ── ターン終了（手動ボタン。endTurn() 関数呼び出しと完全に同じ処理を行う） ──

async function onEndTurn(): Promise<void> {
  if (busy || over) return;
  busy = true;
  const id = battleId;
  setAllRunButtons(false);

  const characterCards = getRunCharacterCards();
  const stage          = activeStages[currentStageIndex];
  const libraryCode = entries
    .filter(e => e.kind === "library")
    .map(e => getCode(e.editor))
    .filter(c => c.trim())
    .join("\n\n") || undefined;
  const snap = getDeckSnapshot();
  // チュートリアル中はDaemonをまだ教えていないステップでは、コードも実行も無効化する
  const daemonCodeForRun = tutorialDaemonLocked() ? undefined : getCode(daemonEditor);

  const result = await runUserCode(
    "endTurn();", state, deck.hand, devUnlocks, snap, 10000, libraryCode,
    deck.drawPile, deck.discardPile, characterCards,
    stage.intentPattern, currentIntentIndex,
    daemonCodeForRun, [...deck.deployedCards],
    undefined, false, stage.gimmick, stage.storedValueGimmick, stage.weaknessGimmick, stage.rngGimmick,
    tutorialMode ? deckCards.length : undefined,
  );
  if (id !== battleId) return;
  await processRunResult(result);
}

// ── バトル終了 ──────────────────────────────────────────────────────

async function finish(win: boolean): Promise<void> {
  over = true;
  busy = false;
  setAllRunButtons(false);
  entries.forEach(e => { e.autorun = false; updateAutoBtn(e); }); // 勝敗確定時はAUTOを明示的に止める
  render(state, deck);

  if (!win) {
    if (tutorialMode) {
      appendLog("💀 やられてしまった…もう一度挑戦しよう", "sys");
      showOverlay("💀 もう一度！");
      removeTutorialHintWidget(); // 前回の挑戦で出たヒントは、リトライ時にはリセットする
      const id = battleId;
      await sleep(1200);
      hideOverlay();
      if (id !== battleId) return;
      startBattle();
      return;
    }
    appendLog("💀 敗北...", "sys");
    if (!tutorialMode) {
      const totalBytes = loadTotalBytes();
      appendLog(`💾 バイト +${runByteEarned}（累計 ${totalBytes}）`, "sys");
    }
    recordGameOver(selectedCharacter.id);
    showRunResultModal(false);
    return;
  }

  const clearedStageName = activeStages[currentStageIndex].name;
  appendLog(`✅ ${clearedStageName} を倒した！`, "sys");

  const healed = Math.floor(PLAYER_MAX_HP * HEAL_RATE);
  runPlayerHp  = Math.min(PLAYER_MAX_HP, state.player.hp + healed);
  appendLog(`💊 HP +${healed} 回復 → ${runPlayerHp}`, "heal");

  // Restore disposed cards on stage clear
  deck.restoreDisposedCards();

  let cashEarned = 0;
  if (!tutorialMode) {
    const clearedStage = activeStages[currentStageIndex];
    cashEarned = Math.round(jitterReward(clearedStage.cashReward!, CASH_JITTER) * (1 + pluginBonus("cashMultiplier")));
    const byteEarned = Math.round(jitterReward(clearedStage.byteReward!, BYTE_JITTER) * (1 + pluginBonus("byteMultiplier")));
    runCash += cashEarned;
    runByteEarned += byteEarned;
    addBytes(byteEarned);
    updateCashLabel();
    appendLog(`💰 キャッシュ +${cashEarned}`, "sys");
  }

  // チュートリアルは既存の一本道（totalStages）、通常プレイはマップ上のbossノードクリアで判定する
  const isRunEnd = tutorialMode
    ? currentStageIndex >= totalStages() - 1
    : runCurrentNodeId === "boss";

  if (isRunEnd) {
    if (tutorialMode) {
      appendLog(TUTORIAL_COMPLETE_LOG, "sys");
      showOverlay(TUTORIAL_COMPLETE_OVERLAY);
      const id = battleId;
      await sleep(1800);
      hideOverlay();
      if (id !== battleId) return;
      endTutorialAndReturn();
      return;
    }
    // 全クリアの達成感を出すため、ステージごとの直線報酬とは別枠でボスボーナスを一律加算する（ジッターなし）
    runByteEarned += BOSS_CLEAR_BONUS;
    addBytes(BOSS_CLEAR_BONUS);
    const totalBytes = loadTotalBytes();
    appendLog(`💾 バイト +${runByteEarned}（うちボス撃破ボーナス +${BOSS_CLEAR_BONUS}）（累計 ${totalBytes}）`, "sys");
    appendLog("🏆 全ステージクリア！", "sys");
    recordClear(selectedCharacter.id, Date.now() - runStartTime);
    showRunResultModal(true);
    return;
  }

  if (tutorialMode) currentStageIndex++; // マップモードでは次のcurrentStageIndexはノード選択時に決まる

  const victoryLines = [`✅ ${clearedStageName} を倒した！`, `💊 HP +${healed} 回復 → ${runPlayerHp}`];
  if (!tutorialMode) victoryLines.push(`💰 キャッシュ +${cashEarned}`);

  showVictoryModal(
    victoryLines,
    () => {
      if (tutorialMode) {
        // チュートリアルはランダム報酬なし。各ステージで必要なカードだけを次のtipで指定する。
        tutorialStepIndex++;
        showTutorialTipModal();
        return;
      }

      showRewardScreen(selectedCharacter, (picked) => {
        if (picked) {
          deckCards.push(picked);
          appendLog(`✨ 「${CARDS[picked]?.signature ?? picked}」をデッキに追加`, "sys");
        } else {
          appendLog("スキップ", "sys");
        }
        showMapScreen();
      });
    },
  );
}

// ── 関数リファレンスモーダル ────────────────────────────────────────

// キャラカード・スターターカードは表示しない（後々別途実装予定）。
// 常時ON関数・アンロック関数のみを対象に、アンロック済みを上、未アンロックを下（グレーアウト・クリック不可）に表示する。
// devUnlocksの変化を反映するため、モーダルを開くたびに再描画する。
function renderRefList(): void {
  const body = document.getElementById("ref-body")!;
  body.innerHTML = "";

  const stripSnippet = (s: string) => s.replace(/\$\{1:([^}]*)\}/, "$1");

  type RefRow = { sig: string; desc: string; locked: boolean; lesson?: LessonDef };
  const rows: RefRow[] = [
    ...READ_ITEMS.map(item => ({ sig: stripSnippet(item.insert), desc: item.doc, locked: false })),
    ...UNLOCKABLE_ITEMS.map(item => ({
      sig: stripSnippet(item.insert),
      desc: item.doc,
      locked: !devUnlocks[item.key],
      lesson: LESSONS.find(l => l.requiresFn === item.key && isLessonPurchased(l.id)),
    })),
  ];
  rows.sort((a, b) => Number(a.locked) - Number(b.locked)); // アンロック済み(false)が先、未アンロック(true)が後（安定ソート）

  for (const row of rows) {
    const rowEl = document.createElement("div");
    rowEl.className = "ref-row" + (row.locked ? " ref-row-locked" : "");
    rowEl.innerHTML = `
      <div class="ref-row-top">
        <code class="ref-sig">${row.sig}</code>
        ${row.locked ? '<span class="ref-locked-badge">🔒 未アンロック</span>' : ""}
        ${row.lesson ? '<button class="ref-lesson-btn">📖 レッスンを見る</button>' : ""}
      </div>
      <div class="ref-desc">${row.desc}</div>
    `;
    if (row.lesson) {
      const lesson = row.lesson;
      rowEl.querySelector(".ref-lesson-btn")!.addEventListener("click", (e) => {
        e.stopPropagation();
        showLessonContent(lesson);
      });
    }
    if (!row.locked) {
      rowEl.addEventListener("click", () => {
        const target = lastFocused ?? entries[0]?.editor;
        if (target) insertText(target, `${row.sig};\n`);
        document.getElementById("ref-modal")!.classList.add("hidden");
      });
    }
    body.appendChild(rowEl);
  }
}

// ── レッスン内容モーダル ──────────────────────────────────────────

function buildLessonContentModal(): void {
  const modal = document.createElement("div");
  modal.id = "lesson-content-modal";
  modal.className = "pile-modal hidden";

  const backdrop = document.createElement("div");
  backdrop.className = "pile-backdrop";
  backdrop.addEventListener("click", closeLessonContentModal);

  const popup = document.createElement("div");
  popup.className = "pile-popup lesson-popup";
  popup.innerHTML = `
    <div class="pile-popup-header">
      <span class="pile-popup-title" id="lesson-content-title">📚 レッスン</span>
      <button class="pile-popup-close" id="lesson-content-close">✕</button>
    </div>
    <div id="lesson-content-body" class="lesson-content-body tutorial-modal-body"></div>
  `;

  modal.append(backdrop, popup);
  document.body.appendChild(modal);

  document.getElementById("lesson-content-close")!.addEventListener("click", closeLessonContentModal);
}

async function showLessonContent(lesson: LessonDef): Promise<void> {
  // 戦闘中（キャンバス表示中）は、モーダルではなくキャンバス上のレッスンウィンドウとして開く。
  // メインメニュー側（ショップ・レッスン一覧画面）では従来通り内容モーダルを表示する
  if (!canvasRoot.classList.contains("hidden")) {
    closeLessonListModal();
    document.getElementById("ref-modal")?.classList.add("hidden");
    await openLessonWindow(lesson);
    return;
  }
  document.getElementById("lesson-content-title")!.textContent = `📚 ${lesson.title}`;
  document.getElementById("lesson-content-body")!.innerHTML = await renderMarkdown(lesson.body);
  document.getElementById("lesson-content-modal")!.classList.remove("hidden");
}

function closeLessonContentModal(): void {
  document.getElementById("lesson-content-modal")?.classList.add("hidden");
}

// ── レッスンウィンドウ（戦闘中のキャンバス上に表示） ──────────────────
// エディタ等と同じキャンバス上のウィジェットとして開く。閉じるまで戦闘をまたいでも残るが、
// エディタと違いlocalStorageには保存しない（リロードで消える。数クリックで開き直せるため）

const lessonWindows = new Map<string, HTMLElement>(); // lesson.id → widget要素

// ズームを100%に戻し、指定ウィジェットが画面中央に来るようにパンする
// （キャンバスのtransformは translate(cvX,cvY) scale(cvScale) なので、screen = cv + pos * scale）
function centerCanvasOnWidget(widget: HTMLElement): void {
  cvScale = 1;
  const wx = parseFloat(widget.style.left) || 0;
  const wy = parseFloat(widget.style.top)  || 0;
  cvX = (window.innerWidth  - widget.offsetWidth)  / 2 - wx;
  cvY = (window.innerHeight - widget.offsetHeight) / 2 - wy;
  updateCanvas();
}

async function openLessonWindow(lesson: LessonDef): Promise<void> {
  const existing = lessonWindows.get(lesson.id);
  if (existing) {
    bringToFront(existing);
    centerCanvasOnWidget(existing);
    return;
  }

  // 現在のビュー中央付近（キャンバス座標）に配置。連続で開いたとき完全に重ならないよう少しずらす
  const width   = 420;
  const cascade = lessonWindows.size * 28;
  const wx = (window.innerWidth  / 2 - cvX) / cvScale - width / 2 + cascade;
  const wy = (window.innerHeight / 2 - cvY) / cvScale - 200 + cascade;

  const { widget } = createWidget(`lesson-${lesson.id}`, `📚 ${lesson.title}`, wx, wy, width, `
    <div class="lesson-window-body tutorial-widget-body"></div>
  `);
  lessonWindows.set(lesson.id, widget);

  const closeBtn = document.createElement("button");
  closeBtn.className = "widget-btn danger";
  closeBtn.textContent = "✕";
  widget.querySelector(".widget-header-actions")!.appendChild(closeBtn);
  closeBtn.addEventListener("click", () => {
    widget.remove();
    lessonWindows.delete(lesson.id);
  });

  setupResize(widget, (_w, h) => {
    const body = widget.querySelector<HTMLElement>(".lesson-window-body");
    if (body) body.style.height = `${Math.max(60, h - 56)}px`;
  });

  widget.querySelector<HTMLElement>(".lesson-window-body")!.innerHTML = await renderMarkdown(lesson.body);

  bringToFront(widget);
  centerCanvasOnWidget(widget);
}

// ── レッスン一覧（購入済みのみを表示する閲覧専用） ────────────────────
// メインメニュー起点は専用画面（#lesson-screen）、戦闘中HUD起点は引き続きモーダル（#lesson-list-modal）。
// どちらも同じ一覧描画ロジック（renderLessonListInto）を共有する

function buildLessonListModal(): void {
  const modal = document.createElement("div");
  modal.id = "lesson-list-modal";
  modal.className = "pile-modal hidden";

  const backdrop = document.createElement("div");
  backdrop.className = "pile-backdrop";
  backdrop.addEventListener("click", closeLessonListModal);

  const popup = document.createElement("div");
  popup.className = "pile-popup lesson-list-popup";
  popup.innerHTML = `
    <div class="pile-popup-header">
      <span class="pile-popup-title">📚 レッスン一覧</span>
      <button class="pile-popup-close" id="lesson-list-close">✕</button>
    </div>
    <div id="lesson-list-body" class="shop-lesson-list"></div>
  `;

  modal.append(backdrop, popup);
  document.body.appendChild(modal);

  document.getElementById("lesson-list-close")!.addEventListener("click", closeLessonListModal);
}

function buildLessonScreen(): void {
  const el = document.getElementById("lesson-screen")!;
  el.innerHTML = `
    <div class="char-select-title">📚 レッスン一覧</div>
    <div id="lesson-screen-body" class="shop-lesson-list"></div>
    <button class="char-back-btn" id="lesson-screen-back-btn">← 戻る</button>
  `;
  document.getElementById("lesson-screen-back-btn")!.addEventListener("click", showMenuScreen);
}

function renderLessonListInto(containerId: string): void {
  const listEl = document.getElementById(containerId)!;
  listEl.innerHTML = "";

  const owned = LESSONS.filter(l => isLessonPurchased(l.id));
  if (owned.length === 0) {
    const empty = document.createElement("div");
    empty.className = "pile-popup-empty";
    empty.textContent = "まだ購入したレッスンはありません（🛒 ショップから購入できます）";
    listEl.appendChild(empty);
    return;
  }

  for (const lesson of owned) {
    const row = document.createElement("div");
    row.className = "shop-lesson-row";
    row.innerHTML = `
      <div class="shop-lesson-info">
        <span class="shop-lesson-title">${lesson.title}</span>
      </div>
      <div class="shop-lesson-actions"><button class="widget-btn shop-view-btn">📖 見る</button></div>
    `;
    row.querySelector(".shop-view-btn")!.addEventListener("click", () => showLessonContent(lesson));
    listEl.appendChild(row);
  }
}

function renderLessonList(): void {
  renderLessonListInto("lesson-list-body");
}

function showLessonListModal(): void {
  renderLessonList();
  document.getElementById("lesson-list-modal")!.classList.remove("hidden");
}

function closeLessonListModal(): void {
  document.getElementById("lesson-list-modal")?.classList.add("hidden");
}

// ── ショップ画面 ────────────────────────────────────────────────────

function buildShopScreen(): void {
  const el = document.getElementById("shop-screen")!;
  el.innerHTML = `
    <span id="shop-byte-label" class="cash-label shop-byte-label">💾 0</span>
    <div class="char-select-title">🛒 ショップ</div>
    <div class="shop-section-label">📚 レッスン</div>
    <div id="shop-lesson-list" class="shop-lesson-list"></div>
    <div class="shop-section-label">🔓 アンロック関数</div>
    <div id="shop-unlock-list" class="shop-lesson-list"></div>
    <div class="shop-footer">💡 購入すると、そのターンからバトル中に対応する関数が使えるようになります</div>
    <button class="char-back-btn" id="shop-screen-back-btn">← 戻る</button>
  `;
  document.getElementById("shop-screen-back-btn")!.addEventListener("click", showMenuScreen);
}

function renderShopUnlockList(): void {
  const listEl = document.getElementById("shop-unlock-list")!;
  listEl.innerHTML = "";

  const items = [...UNLOCKABLE_ITEMS].sort((a, b) => a.byteCost - b.byteCost);

  for (const item of items) {
    const owned      = isUnlockPurchased(item.key);
    const totalBytes = loadTotalBytes();
    const affordable = totalBytes >= item.byteCost;

    const row = document.createElement("div");
    row.className = "shop-lesson-row";
    row.innerHTML = `
      <div class="shop-lesson-info">
        <span class="shop-lesson-title">${item.label}()</span>
        <span class="shop-lesson-req">${item.doc}</span>
      </div>
      <div class="shop-lesson-actions">
        ${owned
          ? `<span class="shop-owned-badge">✅ 購入済み</span>`
          : `<button class="widget-btn primary shop-buy-btn" ${affordable ? "" : "disabled"}>💾 ${item.byteCost} で購入</button>`}
      </div>
    `;

    if (!owned) {
      row.querySelector(".shop-buy-btn")!.addEventListener("click", () => {
        if (!trySpendBytes(item.byteCost)) return;
        purchaseUnlock(item.key);
        renderShopUnlockList();
        renderShopLessonList();
        updateShopByteLabel();
      });
    }

    listEl.appendChild(row);
  }
}

function renderShopLessonList(): void {
  const listEl = document.getElementById("shop-lesson-list")!;
  listEl.innerHTML = "";

  for (const lesson of LESSONS) {
    const owned         = isLessonPurchased(lesson.id);
    const prereqMet     = !lesson.requiresFn || devUnlocks[lesson.requiresFn];
    const totalBytes    = loadTotalBytes();
    const affordable    = totalBytes >= lesson.byteCost;

    const row = document.createElement("div");
    row.className = "shop-lesson-row";

    let statusHtml: string;
    if (owned) {
      statusHtml = `<button class="widget-btn shop-view-btn">📖 見る</button>`;
    } else if (!prereqMet) {
      statusHtml = `<span class="shop-locked-note">🔒 ${lesson.requiresFn}() をアンロックしてください</span>`;
    } else {
      statusHtml = `<button class="widget-btn primary shop-buy-btn" ${affordable ? "" : "disabled"}>💾 ${lesson.byteCost} で購入</button>`;
    }

    row.innerHTML = `
      <div class="shop-lesson-info">
        <span class="shop-lesson-title">${lesson.title}</span>
        <span class="shop-lesson-req">${lesson.requiresFn ? `前提: ${lesson.requiresFn}()` : "前提条件なし"}</span>
      </div>
      <div class="shop-lesson-actions">${statusHtml}</div>
    `;

    if (owned) {
      row.querySelector(".shop-view-btn")!.addEventListener("click", () => showLessonContent(lesson));
    } else if (prereqMet) {
      const buyBtn = row.querySelector(".shop-buy-btn") as HTMLButtonElement | null;
      buyBtn?.addEventListener("click", () => {
        if (!trySpendBytes(lesson.byteCost)) return;
        purchaseLesson(lesson.id);
        renderShopLessonList();
        updateShopByteLabel();
      });
    }

    listEl.appendChild(row);
  }
}

function buildReferenceModal(): void {
  const modal = document.createElement("div");
  modal.id = "ref-modal";
  modal.className = "pile-modal hidden";

  const backdrop = document.createElement("div");
  backdrop.className = "pile-backdrop";
  backdrop.addEventListener("click", () => modal.classList.add("hidden"));

  const popup = document.createElement("div");
  popup.className = "pile-popup ref-popup";
  popup.innerHTML = `
    <div class="pile-popup-header">
      <span class="pile-popup-title">📖 関数リファレンス</span>
      <button class="pile-popup-close" id="ref-close-btn">✕</button>
    </div>
    <div id="ref-body" class="ref-body"></div>
  `;

  modal.append(backdrop, popup);
  document.body.appendChild(modal);

  document.getElementById("ref-close-btn")!.addEventListener("click", () => {
    modal.classList.add("hidden");
  });

  const hudEl = document.getElementById("hud")!;
  const refBtn = document.createElement("button");
  refBtn.id = "ref-btn";
  refBtn.textContent = "📖 関数一覧";
  hudEl.insertBefore(refBtn, hudEl.firstChild);
  refBtn.addEventListener("click", () => {
    renderRefList();
    modal.classList.toggle("hidden");
  });

  const lessonListBtn = document.createElement("button");
  lessonListBtn.id = "lesson-list-btn";
  lessonListBtn.textContent = "📚 レッスン一覧";
  hudEl.insertBefore(lessonListBtn, refBtn.nextSibling);
  lessonListBtn.addEventListener("click", showLessonListModal);
}

// ── ホームボタン ────────────────────────────────────────────────────

document.getElementById("home-btn")!.addEventListener("click", async () => {
  const message = tutorialMode
    ? "チュートリアルを終了してキャラクター選択に戻りますか？"
    : "ゲームを終了してメインメニューに戻りますか？";
  if (await askConfirm(message)) {
    abortBattle();
    if (tutorialMode) {
      endTutorialAndReturn();
    } else {
      showMenuScreen();
    }
  }
});

// ── イベント ────────────────────────────────────────────────────────

window.addEventListener("insert-snippet", (e) => {
  const sig    = (e as CustomEvent<string>).detail;
  const target = lastFocused ?? entries[0]?.editor;
  if (!target) return;
  insertText(target, `${sig};\n`);
});

document.getElementById("add-main-btn")!.addEventListener("click", () => {
  const last = entries[entries.length - 1];
  const x    = last ? parseFloat(last.widget.style.left) + 30 : 700;
  const y    = last ? parseFloat(last.widget.style.top)  + 30 : 20;
  addEditor("", "", x, y, "main").editor.focus();
  saveEditorState(); // 入力しないまま再読み込みしても残るように、追加の時点で保存する
});

document.getElementById("add-lib-btn")!.addEventListener("click", () => {
  const last = entries[entries.length - 1];
  const x    = last ? parseFloat(last.widget.style.left) + 30 : 700;
  const y    = last ? parseFloat(last.widget.style.top)  + 30 : 20;
  addEditor("", LIBRARY_INITIAL_CODE, x, y, "library").editor.focus();
  saveEditorState(); // 入力しないまま再読み込みしても残るように、追加の時点で保存する
});

document.getElementById("editor-preset-btn")!.addEventListener("click", showPresetModal);
updateLogSpeedBtn();
document.getElementById("log-speed-btn")!.addEventListener("click", cycleLogSpeed);
updateHighlightBtn();
document.getElementById("highlight-toggle-btn")!.addEventListener("click", toggleHighlight);

document.getElementById("end-turn-btn")!.addEventListener("click", onEndTurn);
document.getElementById("restart-btn")!.addEventListener("click", () => {
  if (tutorialMode) endTutorialAndReturn();
  else showMenuScreen();
});

// ── 起動 ────────────────────────────────────────────────────────────

buildPileModal();
buildCyclerModal();
buildRewardModal();
buildVictoryModal();
buildPresetModal();
buildStatsModal();
buildRunResultModal();
buildTutorialModal();
buildReferenceModal();
buildLessonContentModal();
buildLessonListModal();
buildEnemyWidget();
buildPlayerWidget();
buildLogWidget();
buildDeckWidget();
buildConsoleWidget();
buildDaemonWidget();
defaultWidgetLayout = captureWidgetLayout();
mountBuildInfo(); // 画面右下のビルド情報（バージョン・ブランチ・コミットID）

// エディタ復元 or デフォルト
function clearAllEditors(): void {
  for (const e of [...entries]) {
    e.editor.dispose();
    e.widget.remove();
    const idx = entries.indexOf(e);
    if (idx !== -1) entries.splice(idx, 1);
  }
}

function restoreEditorsFromStorage(): void {
  const savedEditors = loadEditorState();
  if (savedEditors && savedEditors.length > 0) {
    for (const s of savedEditors) {
      addEditor(s.title, s.code, s.x, s.y, s.kind, s.h, s.w);
    }
  } else {
    addEditor("editor #1", INITIAL_CODE, 690, 20, "main");
  }
}

restoreEditorsFromStorage();

updateCanvas();
buildMenuScreen();
buildCharSelectScreen();
buildShopScreen();
buildLessonScreen();
showMenuScreen();

// 開発用フック & アンロックパネル
if (import.meta.env.DEV) {
  const w = window as unknown as Record<string, unknown>;
  w.__setCode         = (c: string) => { const v = lastFocused ?? entries[0]?.editor; if (v) setCode(v, c); };
  w.__setLibCode      = (c: string) => { const lib = entries.find(e => e.kind === "library"); if (lib) setCode(lib.editor, c); };
  w.__startCompletion = () => entries[0]?.editor.trigger("keyboard", "editor.action.triggerSuggest", {});
  w.__state           = () => state;
  w.__hand            = () => deck?.hand;
  w.__skipToStage     = (i: number) => { currentStageIndex = i; startBattle(); };
  // チュートリアルの特定ステップへ直接ジャンプする（tutorialStepIndex/deckCards両方を同期する。テスト用）
  w.__skipToTutorialStep = (i: number) => {
    if (!tutorialMode) return;
    tutorialStepIndex = i;
    currentStageIndex = i;
    deckCards = [...TUTORIAL_STEPS[i].deck];
    startBattle();
  };
  w.__entries         = () => entries;
  w.__runMap          = () => runMap;
  w.__runCurrentNodeId = () => runCurrentNodeId;
  w.__addCash         = (n: number) => { runCash += n; updateCashLabel(); };
  // reachability無視で任意のノードへ強制的に入る（マップ機能のデバッグ用）
  w.__forceEnterNode  = (id: string) => {
    if (!runMap) return;
    const node = findNode(runMap, id);
    if (!node) return;
    runCurrentNodeId = id;
    if (node.type === "shop") showPackageManagerScreen();
    else if (node.type === "event") showEventScreen();
    else { currentStageIndex = node.stageIndex!; showGameScreen(); startBattle(); }
  };
  // Monacoエディタを介さずコードを直接実行し、この呼び出しで増えたバトルログだけを返す
  // （カード効果の動作確認用。DevToolsコンソールから `await __runCode("attack();")` のように使う）
  w.__runCode = async (code: string): Promise<Array<{ text: string; cls: string }>> => {
    const entry = entries[0];
    if (!entry) return [];
    const before = getRunLog().length;
    setCode(entry.editor, code);
    await onRun(entry);
    return [...getRunLog()].slice(before);
  };
  // コスト0で敵に大ダメージを与える（デバッグ用。ボス撃破後の演出・勝利フローの確認などに使う）
  w.__megaAttack = (dmg = 10000) => {
    if (!state || over) return;
    const before = state.enemy.hp;
    state.enemy.hp = Math.max(0, state.enemy.hp - dmg);
    const dealt = before - state.enemy.hp;
    appendLog(`💀 [DEV] 最強アタック: 敵に ${dealt} ダメージ（コスト0）`, "dmg");
    render(state, deck, getDisabledCards());
    if (state.enemy.hp <= 0) finish(true);
  };
  // 実行ガードの状態（__runCodeが即座に返る原因の切り分け用）
  w.__flags = () => ({ busy, over, startingBattle });
  // 現在の主要な数値状態をまとめて返す（__runCode前後の差分確認用）
  w.__snapshot = () => state ? {
    mainClock: state.energy, maxMainClock: state.maxEnergy,
    hp: state.player.hp, maxHp: state.player.maxHp,
    storedValue: state.storedValue, comboCount: state.comboCount,
    enemyHp: state.enemy.hp,
    hand: deck?.hand.map(id => CARDS[id]?.fn ?? id) ?? [],
  } : null;

  const hudEl = document.getElementById("hud")!;
  const unlockBtn = document.createElement("button");
  unlockBtn.id = "unlock-panel-btn";
  unlockBtn.textContent = "🔓 アンロック";
  unlockBtn.style.cssText = "color:#ffd24a;border-color:#ffd24a;";
  hudEl.insertBefore(unlockBtn, hudEl.firstChild);

  const panel = document.createElement("div");
  panel.id = "unlock-panel";
  panel.className = "unlock-panel hidden";
  const unlockRows = UNLOCKABLE_ITEMS.map(item => `
    <label class="unlock-row">
      <span class="unlock-name">${item.insert.replace(/\$\{1:([^}]*)\}/, "$1")}</span>
      <span class="unlock-desc">${item.doc}</span>
      <label class="toggle-switch">
        <input type="checkbox" data-key="${item.key}">
        <span class="toggle-slider"></span>
      </label>
    </label>
  `).join("");

  panel.innerHTML = `
    <div class="unlock-panel-header">
      <span>🔓 アンロック関数 <span class="dev-badge">DEV</span></span>
      <button class="pile-popup-close" id="unlock-panel-close">✕</button>
    </div>
    <div class="unlock-panel-body">
      <div class="unlock-section-label">個別アンロック（購入状況に関わらずここで一時ON/OFF）</div>
      ${unlockRows}
    </div>
  `;
  document.body.appendChild(panel);

  panel.querySelectorAll<HTMLInputElement>("input[data-key]").forEach(cb => {
    const key = cb.dataset.key as keyof UnlockFunctions;
    cb.addEventListener("change", () => {
      devUnlocks = { ...devUnlocks, [key]: cb.checked };
    });
  });

  // パネルを開くたびに、現在のdevUnlocks（購入状況＋前回までのDEVトグル）でチェック状態を同期する
  const syncUnlockPanelCheckboxes = (): void => {
    panel.querySelectorAll<HTMLInputElement>("input[data-key]").forEach(cb => {
      const key = cb.dataset.key as keyof UnlockFunctions;
      cb.checked = devUnlocks[key];
    });
  };
  syncUnlockPanelCheckboxes();

  unlockBtn.addEventListener("click", () => {
    if (panel.classList.contains("hidden")) syncUnlockPanelCheckboxes();
    panel.classList.toggle("hidden");
  });
  document.getElementById("unlock-panel-close")!.addEventListener("click", () => {
    panel.classList.add("hidden");
  });

  // ── 戦闘DEVパネル（カードの追加・削除、敵を倒す、無敵） ──────────
  const devBattleBtn = document.createElement("button");
  devBattleBtn.id = "dev-battle-btn";
  devBattleBtn.textContent = "🛠 戦闘DEV";
  devBattleBtn.style.cssText = "color:#ffd24a;border-color:#ffd24a;";
  hudEl.insertBefore(devBattleBtn, unlockBtn.nextSibling);

  const devBattle = document.createElement("div");
  devBattle.id = "dev-battle-panel";
  devBattle.className = "unlock-panel hidden";
  devBattle.innerHTML = `
    <div class="unlock-panel-header">
      <span>🛠 戦闘DEV <span class="dev-badge">DEV</span></span>
      <button class="pile-popup-close" id="dev-battle-close">✕</button>
    </div>
    <div class="unlock-panel-body">
      <div class="unlock-section-label">戦闘</div>
      <div class="dev-menu-row">
        <button class="widget-btn danger" id="dev-kill-btn">💀 敵を倒す</button>
        <button class="widget-btn" id="dev-invincible-btn"></button>
      </div>
      <div class="unlock-section-label">好きな敵と戦う（今の戦闘をやり直す）</div>
      <div class="dev-menu-row">
        <select class="dev-menu-input" id="dev-enemy-select"></select>
        <button class="widget-btn primary" id="dev-fight-btn">⚔ 戦う</button>
      </div>
      <div class="unlock-section-label">プラグインを入手</div>
      <div class="dev-menu-row">
        <select class="dev-menu-input" id="dev-plugin-select"></select>
        <button class="widget-btn primary" id="dev-plugin-btn">🔌 入手</button>
      </div>
      <div class="unlock-section-label">カード</div>
      <div class="dev-menu-row">
        <select class="dev-menu-input" id="dev-card-select"></select>
      </div>
      <div class="dev-menu-row">
        <button class="widget-btn primary" id="dev-add-hand-btn">手札に追加</button>
        <button class="widget-btn" id="dev-add-deck-btn">デッキに追加</button>
      </div>
      <div class="dev-menu-row">
        <button class="widget-btn" id="dev-refactor-btn">🔧 リファクタリング</button>
        <button class="widget-btn" id="dev-unrefactor-btn">↩ 解除</button>
      </div>
      <div class="unlock-section-label">手札（押すと削除。デッキからも取り除く）</div>
      <div class="dev-hand-list" id="dev-hand-list"></div>
    </div>
  `;
  document.body.appendChild(devBattle);

  const cardSelect    = devBattle.querySelector<HTMLSelectElement>("#dev-card-select")!;
  const handList      = devBattle.querySelector<HTMLDivElement>("#dev-hand-list")!;
  const invincibleBtn = devBattle.querySelector<HTMLButtonElement>("#dev-invincible-btn")!;
  const enemySelect   = devBattle.querySelector<HTMLSelectElement>("#dev-enemy-select")!;
  const pluginSelect  = devBattle.querySelector<HTMLSelectElement>("#dev-plugin-select")!;
  // 実行中や勝敗確定後に状態を書き換えると、ワーカーの結果で上書きされるため操作を受け付けない
  const canEditBattle = (): boolean => !!state && !!deck && !busy && !over;
  const rerenderBattle = (): void => {
    render(state, deck, getDisabledCards());
    syncHandList();
  };
  const syncHandList = (): void => {
    handList.innerHTML = "";
    for (const id of deck?.hand ?? []) {
      const btn = document.createElement("button");
      btn.className = "widget-btn";
      btn.textContent = `✕ ${CARDS[id]?.signature ?? id}${runUpgradedCardIds.includes(id) ? " 🔧" : ""}`;
      btn.addEventListener("click", () => {
        if (!canEditBattle()) return;
        const idx = deck.hand.indexOf(id);
        if (idx === -1) return syncHandList();
        // デッキに含まれるカードならデッキからも削除する。
        // 「手札に追加」で一時的に増やした分は、デッキの枚数を超えているので手札から消すだけにする
        const inBattle = [...deck.hand, ...deck.drawPile, ...deck.discardPile, ...deck.disposedCards, ...deck.deployedCards]
          .filter(c => c === id).length;
        const deckIdx = deckCards.indexOf(id);
        deck.hand.splice(idx, 1);
        if (!tutorialMode && deckIdx !== -1 && inBattle <= deckCards.filter(c => c === id).length) {
          deckCards.splice(deckIdx, 1);
          setDeckCount(deckCards.length);
        }
        appendLog(`🛠 [DEV] 手札から ${CARDS[id]?.signature ?? id} を削除`, "sys");
        rerenderBattle();
      });
      handList.appendChild(btn);
    }
  };
  const syncDevBattle = (): void => {
    // 現在のキャラ（チュートリアルはそのステップ）で呼び出せるカードだけを選べるようにする
    const selected = cardSelect.value;
    cardSelect.innerHTML = [...new Set(getRunCharacterCards())]
      .map(id => `<option value="${id}">${CARDS[id].signature}（${CARDS[id].rarity}）${runUpgradedCardIds.includes(id) ? " 🔧" : ""}</option>`)
      .join("");
    if ([...cardSelect.options].some(o => o.value === selected)) cardSelect.value = selected;
    // 敵とプラグインの選択肢。チュートリアル中は使わない
    const enemy = enemySelect.value || String(currentStageIndex);
    enemySelect.innerHTML = tutorialMode ? "" : activeStages
      .map((st, i) => `<option value="${i}">${i + 1}. ${st.name}（HP ${st.hp}）</option>`)
      .join("");
    enemySelect.value = enemy;
    pluginSelect.innerHTML = tutorialMode ? "" : PLUGINS
      .filter(p => !runActivePluginIds.includes(p.id))
      .map(p => `<option value="${p.id}">${p.name}: ${p.description}</option>`)
      .join("");
    invincibleBtn.textContent = devInvincible ? "🛡 無敵: ON" : "🛡 無敵: OFF";
    syncHandList();
  };

  devBattleBtn.addEventListener("click", () => {
    if (devBattle.classList.contains("hidden")) syncDevBattle();
    devBattle.classList.toggle("hidden");
  });
  // RUNやターン終了で手札が変わった後も、パネルに触れた時点で最新にする
  devBattle.addEventListener("mouseenter", () => {
    if (!devBattle.contains(document.activeElement) || !(document.activeElement instanceof HTMLSelectElement)) syncDevBattle();
  });
  devBattle.querySelector("#dev-fight-btn")!.addEventListener("click", () => {
    if (!canEditBattle() || tutorialMode || startingBattle || !enemySelect.value) return;
    currentStageIndex = Number(enemySelect.value);
    devBattle.classList.add("hidden");
    startBattle();
  });
  devBattle.querySelector("#dev-plugin-btn")!.addEventListener("click", () => {
    const plugin = getPlugin(pluginSelect.value);
    if (!canEditBattle() || tutorialMode || !plugin) return;
    grantPlugin(plugin.id);
    // 最大HPはこの戦闘にもすぐ反映する。ほかの効果は次の戦闘の開始時から
    if (plugin.effect.kind === "maxHp") {
      state.player.maxHp += plugin.effect.amount;
      state.player.hp    += plugin.effect.amount;
    }
    appendLog(`🛠 [DEV] プラグイン「${plugin.name}」を入手`, "sys");
    rerenderBattle();
    syncDevBattle();
  });
  const setRefactored = (on: boolean): void => {
    const id = cardSelect.value as CardId;
    if (!canEditBattle() || tutorialMode || !id) return;
    const label = CARDS[id].signature;
    if (on && !isRefactorEligible(id)) {
      appendLog(`🛠 [DEV] ${label} はリファクタリングの対象外です`, "sys");
      return;
    }
    const idx = runUpgradedCardIds.indexOf(id);
    if (on === (idx !== -1)) return;
    if (on) runUpgradedCardIds.push(id);
    else runUpgradedCardIds.splice(idx, 1);
    state.upgradedCardIds = [...runUpgradedCardIds];
    appendLog(`🛠 [DEV] ${label} を${on ? "リファクタリング" : "元に戻した"}`, "sys");
    rerenderBattle();
    syncDevBattle();
  };
  devBattle.querySelector("#dev-refactor-btn")!.addEventListener("click", () => setRefactored(true));
  devBattle.querySelector("#dev-unrefactor-btn")!.addEventListener("click", () => setRefactored(false));
  devBattle.querySelector("#dev-battle-close")!.addEventListener("click", () => devBattle.classList.add("hidden"));
  devBattle.querySelector("#dev-kill-btn")!.addEventListener("click", () => {
    if (!canEditBattle()) return;
    state.enemy.block = 0;
    state.enemy.hp = 0;
    appendLog("🛠 [DEV] 敵を倒した", "dmg");
    render(state, deck, getDisabledCards());
    devBattle.classList.add("hidden");
    finish(true);
  });
  invincibleBtn.addEventListener("click", () => {
    if (busy) return;
    devInvincible = !devInvincible;
    if (state) state.devInvincible = devInvincible;
    syncDevBattle();
  });
  devBattle.querySelector("#dev-add-hand-btn")!.addEventListener("click", () => {
    if (!canEditBattle() || !cardSelect.value) return;
    const id = cardSelect.value as CardId;
    deck.hand.push(id);
    appendLog(`🛠 [DEV] 手札に ${CARDS[id].signature} を追加`, "sys");
    rerenderBattle();
  });
  devBattle.querySelector("#dev-add-deck-btn")!.addEventListener("click", () => {
    if (!canEditBattle() || !cardSelect.value || tutorialMode) return;
    const id = cardSelect.value as CardId;
    deckCards.push(id);
    deck.discardPile.push(id); // 現在の戦闘でも、山札の補充時に引けるようにする
    setDeckCount(deckCards.length);
    appendLog(`🛠 [DEV] デッキに ${CARDS[id].signature} を追加`, "sys");
    rerenderBattle();
  });

  // ── DEVメニュー（メインメニュー右上） ────────────────────────────
  const devMenuBtn = document.createElement("button");
  devMenuBtn.id = "dev-menu-btn";
  devMenuBtn.className = "dev-menu-btn";
  devMenuBtn.textContent = "🛠 DEVメニュー";
  document.getElementById("menu-screen")!.appendChild(devMenuBtn);

  const devMenuPanel = document.createElement("div");
  devMenuPanel.id = "dev-menu-panel";
  devMenuPanel.className = "dev-menu-panel hidden";
  devMenuPanel.innerHTML = `
    <div class="unlock-panel-header">
      <span>🛠 DEVメニュー <span class="dev-badge">DEV</span></span>
      <button class="pile-popup-close" id="dev-menu-close">✕</button>
    </div>
    <div class="unlock-panel-body">
      <div class="unlock-section-label">バイトを追加</div>
      <div class="dev-menu-row">
        <input type="number" id="dev-menu-byte-input" class="dev-menu-input" value="1000" min="0" />
        <button class="widget-btn primary" id="dev-menu-add-bytes-btn">➕ 追加</button>
      </div>
      <div class="unlock-section-label">購入済みアイテムをリセット</div>
      <div class="dev-menu-row">
        <button class="widget-btn danger" id="dev-menu-reset-purchases-btn">🔄 レッスン・アンロックを未購入に戻す</button>
      </div>
    </div>
  `;
  document.getElementById("menu-screen")!.appendChild(devMenuPanel);

  devMenuBtn.addEventListener("click", () => devMenuPanel.classList.toggle("hidden"));
  document.getElementById("dev-menu-close")!.addEventListener("click", () => {
    devMenuPanel.classList.add("hidden");
  });
  document.getElementById("dev-menu-add-bytes-btn")!.addEventListener("click", () => {
    const input  = document.getElementById("dev-menu-byte-input") as HTMLInputElement;
    const amount = parseInt(input.value, 10);
    if (!Number.isFinite(amount) || amount <= 0) return;
    addBytes(amount);
  });
  document.getElementById("dev-menu-reset-purchases-btn")!.addEventListener("click", () => {
    localStorage.removeItem("runtime_rogue_lessons");
    localStorage.removeItem("runtime_rogue_purchased_unlocks");
    if (!tutorialMode) devUnlocks = computeUnlocksFromPurchases();
  });
}

void CARDS;
