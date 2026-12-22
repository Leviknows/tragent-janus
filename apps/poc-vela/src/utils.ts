export function waitFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    let remaining = count;
    const step = () => {
      remaining -= 1;
      if (remaining <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

export function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function clearStage(stage: HTMLElement): void {
  stage.replaceChildren();
}

export function createBox(stage: HTMLElement, width?: number, height?: number): HTMLDivElement {
  const el = document.createElement('div');
  el.style.width = width ? `${width}px` : '100%';
  el.style.height = height ? `${height}px` : '100%';
  el.style.position = 'relative';
  stage.appendChild(el);
  return el;
}

export function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}
