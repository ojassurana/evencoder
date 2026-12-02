#!/usr/bin/env bash
# Prompts for the secrets EvenCoder (glasses) needs and stores them in .secrets.env
# (gitignored, mode 600). Input is hidden; nothing is echoed or sent anywhere.
# Re-run any time to change a value; press Enter to keep the existing one.
set -euo pipefail
cd "$(dirname "$0")/.."
FILE=.secrets.env
touch "$FILE"; chmod 600 "$FILE"

current() { grep -E "^$1=" "$FILE" 2>/dev/null | head -1 | cut -d= -f2- || true; }

ask() { # ask NAME "description"
  local name=$1 desc=$2 old val
  old=$(current "$name")
  echo
  echo "$name"
  echo "  $desc"
  if [ -n "$old" ]; then printf "  (already set - press Enter to keep) > "; else printf "  paste, then Enter > "; fi
  IFS= read -rs val; echo
  val=${val:-$old}
  if [ -z "$val" ]; then echo "  !! left empty"; fi
  grep -vE "^$name=" "$FILE" > "$FILE.tmp" || true
  printf '%s=%s\n' "$name" "$val" >> "$FILE.tmp"
  mv "$FILE.tmp" "$FILE"; chmod 600 "$FILE"
}

echo "EvenCoder - secrets setup (input is hidden while you paste)"

if [ "${1:-}" = "EXA_API_KEY" ]; then
  ask EXA_API_KEY "Exa API key (dashboard.exa.ai -> API Keys). Lets the voice assistant search the web."
  echo
  echo "Saved to $FILE:"
  while IFS='=' read -r k v; do [ -n "$k" ] && echo "  $k: ${#v} chars"; done < "$FILE"
  echo "Done - you can go back to the chat."
  exit 0
fi

ask XAI_API_KEY "xAI API key (console.x.ai -> API Keys). Used for Grok Voice 3.0 (voice control)
  and a small Grok text model (one-line descriptions of each terminal)."

echo
echo "Saved to $FILE:"
while IFS='=' read -r k v; do [ -n "$k" ] && echo "  $k: ${#v} chars"; done < "$FILE"
echo "Done - you can go back to the chat."
