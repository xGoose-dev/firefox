import {
  renderShareCard,
  type ShareCardOptions,
  type ShareTurn,
  type ShareLabels,
} from "./shareCard";

export type ShareSheetTurn = ShareTurn & { number: number; label: string };
export type ShareSheetRequest = {
  turns: ShareSheetTurn[];
  selectedIndex: number;
  labels: ShareLabels;
  /** The options the sheet opens with, usually the ones used last time. */
  options: ShareCardOptions;
  /** Offer the clipboard only where the page lets the extension write images to it. */
  canCopy: boolean;
  /** The main action opens the system share sheet instead of saving a file. */
  systemShare: boolean;
  onOptionsChange(options: ShareCardOptions): void;
  onDeliver(image: Blob, action: "copy" | "save"): void;
};

const FORM = `
  <form class="share-sheet-form">
    <header class="share-sheet-header">
      <h2 id="xgoose-share-sheet-heading">Share image</h2>
      <button class="share-sheet-close" type="button" aria-label="Close" title="Close">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18"/></svg>
      </button>
    </header>
    <div class="share-sheet-body">
      <div class="share-preview" tabindex="0" role="group" aria-label="Preview" aria-busy="true">
        <img class="share-preview-image" alt="Share image preview" hidden>
      </div>
      <p class="share-preview-error" role="alert" hidden>Could not create the image. Try again.</p>
      <details class="share-adjust">
        <summary>Adjust content and style</summary>
        <label class="share-sheet-row">
          <span>Include question</span>
          <input class="share-switch" type="checkbox" name="includeQuestion">
        </label>
        <label class="share-sheet-row">
          <span>Include website and steps</span>
          <input class="share-switch" type="checkbox" name="includeSite">
        </label>
        <label class="share-sheet-row">
          <span>Include sources</span>
          <input class="share-switch" type="checkbox" name="includeSources">
        </label>
        <label class="share-sheet-row">
          <span>Text size</span>
          <select name="fontSize">
            <option value="small">Small</option>
            <option value="medium">Standard</option>
            <option value="large">Large</option>
          </select>
        </label>
        <fieldset class="share-theme">
          <legend>Theme</legend>
          <div class="share-swatches">
            <label><input type="radio" name="theme" value="blue"><span>Blue</span></label>
            <label><input type="radio" name="theme" value="white"><span>White</span></label>
            <label><input type="radio" name="theme" value="dark"><span>Dark</span></label>
            <label><input type="radio" name="theme" value="green"><span>Green</span></label>
            <label><input type="radio" name="theme" value="pink"><span>Pink</span></label>
          </div>
        </fieldset>
        <fieldset class="share-turns" hidden>
          <legend>Conversation turns</legend>
          <div class="share-turn-list"></div>
        </fieldset>
      </details>
    </div>
    <footer class="share-sheet-footer">
      <button class="share-sheet-copy" type="button">Copy image</button>
      <button class="share-sheet-submit" type="submit" autofocus></button>
    </footer>
  </form>
`;

export function openShareSheet(panel: HTMLElement, request: ShareSheetRequest): void {
  if (panel.querySelector(".share-sheet[open]")) return;
  const { turns, labels } = request;
  const returnFocus = (panel.getRootNode() as ShadowRoot).activeElement;
  const dialog = document.createElement("dialog");
  dialog.className = "share-sheet";
  dialog.setAttribute("aria-labelledby", "xgoose-share-sheet-heading");
  dialog.innerHTML = FORM;
  const form = dialog.querySelector("form")!;
  const preview = form.querySelector<HTMLElement>(".share-preview")!;
  const picture = form.querySelector<HTMLImageElement>(".share-preview-image")!;
  const failure = form.querySelector<HTMLElement>(".share-preview-error")!;
  const copy = form.querySelector<HTMLButtonElement>(".share-sheet-copy")!;
  const submit = form.querySelector<HTMLButtonElement>(".share-sheet-submit")!;
  const turnList = form.querySelector(".share-turn-list")!;
  const control = <T extends HTMLElement>(name: string) => form.querySelector<T>(`[name=${name}]`)!;
  control<HTMLInputElement>("includeQuestion").checked = request.options.includeQuestion;
  control<HTMLInputElement>("includeSite").checked = request.options.includeSite;
  control<HTMLInputElement>("includeSources").checked = request.options.includeSources;
  control<HTMLSelectElement>("fontSize").value = request.options.fontSize;
  form.querySelector<HTMLInputElement>(`[name=theme][value=${request.options.theme}]`)!.checked = true;
  submit.textContent = request.systemShare ? "Share" : "Save image";
  copy.hidden = !request.canCopy;

  if (turns.length > 1) {
    form.querySelector(".share-turns")!.removeAttribute("hidden");
    turns.forEach((turn, index) => {
      const label = document.createElement("label");
      label.className = "share-turn";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.name = "turn";
      checkbox.value = String(index);
      checkbox.checked = index === request.selectedIndex;
      const number = document.createElement("span");
      number.className = "share-turn-number";
      number.innerHTML = "<span>Turn</span> ";
      number.append(String(turn.number));
      const question = document.createElement("span");
      question.className = "share-turn-label";
      question.setAttribute("data-no-i18n", "");
      question.textContent = turn.label;
      question.title = turn.label;
      label.append(checkbox, number, question);
      turnList.append(label);
    });
  }

  const options = (data: FormData): ShareCardOptions => ({
    includeQuestion: data.has("includeQuestion"),
    includeSite: data.has("includeSite"),
    includeSources: data.has("includeSources"),
    fontSize: data.get("fontSize") as ShareCardOptions["fontSize"],
    theme: data.get("theme") as ShareCardOptions["theme"],
  });
  // The preview is the image itself, so what the user checks is what they send.
  let image: Blob | null = null;
  let imageUrl = "";
  let stale = true;
  let frame = 0;
  function draw(): Blob | null {
    if (!stale) return image;
    stale = false;
    cancelAnimationFrame(frame);
    const data = new FormData(form);
    const chosen = turns.length > 1 ? data.getAll("turn").map(index => turns[Number(index)]!) : [turns[request.selectedIndex]!];
    try {
      image = chosen.length ? renderShareCard(chosen, labels, options(data)) : null;
      failure.hidden = true;
    } catch (error) {
      console.warn("[xgoose] could not create the share image", error);
      image = null;
      failure.hidden = false;
    }
    URL.revokeObjectURL(imageUrl);
    imageUrl = image ? URL.createObjectURL(image) : "";
    picture.hidden = !image;
    if (image) picture.src = imageUrl;
    else picture.removeAttribute("src");
    preview.removeAttribute("aria-busy");
    copy.disabled = submit.disabled = !image;
    return image;
  }
  function refresh(): void {
    stale = true;
    preview.setAttribute("aria-busy", "true");
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  }
  function deliver(action: "copy" | "save"): void {
    const ready = draw();
    if (!ready) return;
    dialog.close();
    request.onDeliver(ready, action);
  }

  form.addEventListener("change", event => {
    if ((event.target as Element).matches("[name=turn]")) {
      refresh();
      return;
    }
    request.onOptionsChange(options(new FormData(form)));
    refresh();
  });
  form.querySelector(".share-sheet-close")!.addEventListener("click", () => dialog.close());
  copy.addEventListener("click", () => deliver("copy"));
  form.addEventListener("submit", event => {
    event.preventDefault();
    deliver("save");
  });

  function positionDialog(): void {
    const rect = panel.getBoundingClientRect();
    dialog.style.left = `${rect.left + rect.width / 2}px`;
    dialog.style.top = `${rect.top + rect.height / 2}px`;
    dialog.style.width = `${Math.min(440, rect.width - 20)}px`;
    dialog.style.maxHeight = `${rect.height - 20}px`;
  }
  const resize = new ResizeObserver(positionDialog);
  const listeners = new AbortController();
  dialog.addEventListener("close", () => {
    resize.disconnect();
    listeners.abort();
    cancelAnimationFrame(frame);
    URL.revokeObjectURL(imageUrl);
    dialog.remove();
    if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus({ preventScroll: true });
  }, { once: true });
  panel.append(dialog);
  positionDialog();
  dialog.showModal();
  refresh();
  resize.observe(panel);
  window.addEventListener("resize", positionDialog, { signal: listeners.signal });
  window.visualViewport?.addEventListener("resize", positionDialog, { signal: listeners.signal });
  window.visualViewport?.addEventListener("scroll", positionDialog, { signal: listeners.signal });
}
