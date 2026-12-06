// 画面右下に、いま動いているビルドの情報（バージョン・ブランチ・コミットID）を表示する。
// クリックすると、不具合の環境欄にそのまま貼れる書式（「バージョン - ブランチ コミットID」）をコピーする。

const REPORT_TEXT = `バージョン - ${__GIT_BRANCH__} ${__GIT_COMMIT__}`;
const LABEL_TEXT = `v${__APP_VERSION__} / ${__GIT_BRANCH__} / ${__GIT_COMMIT__}`;

// クリップボードAPIが使えない環境（許可がない、非セキュアなど）向けの代替
function copyWithSelection(text: string): boolean {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return copyWithSelection(text);
  }
}

export function mountBuildInfo(): void {
  const el = document.createElement("div");
  el.id = "build-info";
  el.textContent = LABEL_TEXT;
  el.title = `クリックでコピー: ${REPORT_TEXT}`;

  let timer: ReturnType<typeof setTimeout> | null = null;
  el.addEventListener("click", async () => {
    const ok = await copyText(REPORT_TEXT);
    el.textContent = ok ? "コピーしました" : "コピーできませんでした（文字を選択してコピーしてください）";
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { el.textContent = LABEL_TEXT; }, 1500);
  });

  document.body.appendChild(el);
}
