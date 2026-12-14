# use_homebrew [prefix]
#
# Loads the Homebrew environment from the given prefix. Without one, uses the
# brew in PATH, or else the first brew found in the default prefixes.
use_homebrew() {
	_explicit=$#
	if [ $# -eq 0 ]; then
		_brew=$(command -v brew) || _brew=
		set -- "${_brew%/bin/brew}" "${HOMEBREW_PREFIX:-}" \
			/opt/homebrew /usr/local /home/linuxbrew/.linuxbrew "$HOME/.linuxbrew"
		unset _brew
	fi

	for _prefix; do
		if [ -x "$_prefix/bin/brew" ]; then
			eval "$("$_prefix/bin/brew" shellenv)"
			unset _explicit _prefix
			return 0
		fi
	done
	unset _prefix

	# Only prefixes given by the caller are worth complaining about.
	if [ "$_explicit" -gt 0 ]; then
		log_error "use_homebrew: brew not found in $*"
		unset _explicit
		return 1
	fi
	unset _explicit
}
