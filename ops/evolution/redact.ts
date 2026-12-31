// WP-EV7: sensur av legitimasjon i URL-er før noe skrives ut eller lagres (lockfil-nøkler, mappenavn i pnpm-lageret og nedlastings-URL-er). Ren funksjon.

/** `skjema://bruker:passord@vert` → `skjema://***@vert`, det samme i pnpms mappenavn (`://` skrives `+++`), og kjente hemmelige spørringsparametre. */
export function censorUrls(text: string): string {
  return text
    .replace(/:\/\/[^/\s"'<>\\]*@/g, "://***@")
    .replace(/(\+\+\+)(?:[^/\s"'<>\\@+]|\+(?!\+\+))*@/g, "$1***@")
    .replace(/([?&](?:access_token|auth_token|token|auth|api_?key|key|secret|password|signature|sig|x-amz-signature|x-amz-credential|x-amz-security-token)=)[^&#\s"'\\]*/gi, "$1***");
}
