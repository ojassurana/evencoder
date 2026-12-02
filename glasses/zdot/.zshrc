# EvenCoder shim: run your own ~/.zshrc, then keep EvenCoder's `open` first on PATH.
_ec_zdot="$ZDOTDIR"; ZDOTDIR="$HOME"
[[ -f "$HOME/.zshrc" ]] && source "$HOME/.zshrc"
ZDOTDIR="$_ec_zdot"
# zsh picked its history file while ZDOTDIR pointed here: keep history in the usual place.
[[ "$HISTFILE" == "$_ec_zdot"/* ]] && HISTFILE="$HOME/.zsh_history"
[[ -n "$EVENCODER_BIN" ]] && export PATH="$EVENCODER_BIN:${PATH//$EVENCODER_BIN:/}"
# A non-login shell ends here; a login shell finishes in .zlogin.
[[ -o login ]] || { ZDOTDIR="$HOME"; unset _ec_zdot; }
