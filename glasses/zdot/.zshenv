# EvenCoder shim: run your own ~/.zshenv, then keep EvenCoder's `open` first on PATH.
_ec_zdot="$ZDOTDIR"; ZDOTDIR="$HOME"
[[ -f "$HOME/.zshenv" ]] && source "$HOME/.zshenv"
ZDOTDIR="$_ec_zdot"
[[ -n "$EVENCODER_BIN" ]] && export PATH="$EVENCODER_BIN:${PATH//$EVENCODER_BIN:/}"
