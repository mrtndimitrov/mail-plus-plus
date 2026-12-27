let saved: Record<string, string> = {}

/** Has to finish before the page is shown, so that it starts out the way it was left. */
export async function loadRemembered(): Promise<void> {
  saved = await window.mail.remembered()
}

/** How the person left some part of the window. Older versions kept this in the browser's storage. */
export const recall = (key: string): string | null => saved[key] ?? localStorage.getItem(key)

/** Written to the database at once: the browser's storage loses the last changes when the app is stopped abruptly. */
export function remember(key: string, value: string): void {
  saved[key] = value
  void window.mail.remember(key, value)
}
