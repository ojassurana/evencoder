# EvenCoder shim: run your own ~/.zlogin, then keep EvenCoder's `open` first on PATH.
_ec_zdot="$ZDOTDIR"; ZDOTDIR="$HOME"
[[ -f "$HOME/.zlogin" ]] && source "$HOME/.zlogin"
ZDOTDIR="$_ec_zdot"
[[ -n "$EVENCODER_BIN" ]] && export PATH="$EVENCODER_BIN:${PATH//$EVENCODER_BIN:/}"
ZDOTDIR="$HOME"; unset _ec_zdot
