// ゲーム内の確認ウィンドウ。ブラウザ標準のconfirm()は使わない
// （exe版ではconfirm()を閉じた後、エディタにカーソルが出るのに入力できなくなるため）

let openDialog: Promise<boolean> | null = null;

// 表示中はtrue。confirm()と同じようにゲームの進行を止めるために参照する
export function isConfirmOpen(): boolean {
  return openDialog !== null;
}

export function askConfirm(message: string): Promise<boolean> {
  // 二重に開かない
  if (openDialog) return Promise.resolve(false);

  openDialog = new Promise<boolean>((resolve) => {
    const root = document.createElement("div");
    root.className = "confirm-modal";
    root.innerHTML = `
      <div class="pile-backdrop"></div>
      <div class="confirm-box" role="alertdialog" aria-modal="true">
        <div class="confirm-message"></div>
        <div class="confirm-actions">
          <button type="button" class="widget-btn confirm-cancel">キャンセル</button>
          <button type="button" class="widget-btn primary confirm-ok">OK</button>
        </div>
      </div>
    `;
    root.querySelector(".confirm-message")!.textContent = message;
    const ok     = root.querySelector<HTMLButtonElement>(".confirm-ok")!;
    const cancel = root.querySelector<HTMLButtonElement>(".confirm-cancel")!;

    const close = (result: boolean) => {
      window.removeEventListener("keydown", onKey, true);
      root.remove();
      openDialog = null;
      resolve(result);
    };
    // 表示中のキー操作は、背後のエディタや他のモーダルに渡さない
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); close(false); }
      else if (e.key === "Tab") { e.preventDefault(); (document.activeElement === ok ? cancel : ok).focus(); }
      else if (e.key !== "Enter" && e.key !== " ") e.preventDefault();
    };

    ok.addEventListener("click", () => close(true));
    cancel.addEventListener("click", () => close(false));
    window.addEventListener("keydown", onKey, true);
    document.body.appendChild(root);
    ok.focus();
  });
  return openDialog;
}
