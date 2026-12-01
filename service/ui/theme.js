/*
 * The board's theme: System follows the browser's own preference, Light and
 * Dark override it. The choice is remembered in this browser alone, and is
 * applied before the page first draws, so it never flashes the other theme.
 * A classic script, loaded in <head> before the stylesheet, for that reason.
 * Storage that is blocked or full leaves the board on System, unremembered.
 */
(() => {
  const KEY = "agent-workflows:theme";
  const CHOICES = ["system", "light", "dark"];

  const read = () => {
    try {
      const stored = localStorage.getItem(KEY);
      return CHOICES.includes(stored) ? stored : "system";
    } catch {
      return "system";
    }
  };

  const remember = (choice) => {
    try {
      if (choice === "system") localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, choice);
    } catch {
      // Not remembered; the board still shows it until the page is left.
    }
  };

  const apply = (choice) => {
    const root = document.documentElement;
    // The theme changes at once: no row eases into the new colours behind the rest.
    root.dataset.themeSwitching = "";
    if (choice === "system") delete root.dataset.theme;
    else root.dataset.theme = choice;
    requestAnimationFrame(() => requestAnimationFrame(() => delete root.dataset.themeSwitching));
  };

  apply(read());

  // The computer's own theme changing, with System chosen, switches at once too, as a choice here does.
  // An older browser without the listener skips it; its theme change only eases in.
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
    if (document.documentElement.dataset.theme === undefined) apply("system");
  });

  document.addEventListener("DOMContentLoaded", () => {
    const control = document.getElementById("theme");
    if (control === null) return;
    const current = read();
    for (const input of control.querySelectorAll('input[name="theme"]')) {
      input.checked = input.value === current;
      input.addEventListener("change", () => {
        if (!input.checked) return;
        apply(input.value);
        remember(input.value);
      });
    }
  });
})();
