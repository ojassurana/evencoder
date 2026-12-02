# EvenCoder shim: run your own ~/.zprofile, then keep EvenCoder's `open` first on PATH.
_ec_zdot="$ZDOTDIR"; ZDOTDIR="$HOME"
[[ -f "$HOME/.zprofile" ]] && source "$HOME/.zprofile"
ZDOTDIR="$_ec_zdot"
[[ -n "$EVENCODER_BIN" ]] && export PATH="$EVENCODER_BIN:${PATH//$EVENCODER_BIN:/}"
