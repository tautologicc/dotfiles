[[ -r ~/.zshrc.local ]] && source ~/.zshrc.local
# path+=("$HOME/.local/bin")
[[ -x /opt/homebrew/bin/brew ]] && eval "$(/opt/homebrew/bin/brew shellenv)"
(($+commands[direnv])) && eval "$(direnv hook zsh)"
