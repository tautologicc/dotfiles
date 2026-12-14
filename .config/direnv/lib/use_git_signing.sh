# use_git_signing [allowed_signers [signing_key]]
#
# Signs commits and tags with SSH. allowed_signers defaults to
# ~/.ssh/allowed_signers, and a relative path is resolved against the project
# root. Does nothing when the allowed_signers file does not exist.
use_git_signing() {
	_signing_args "$@" || return 0
	has git || return 0
	git rev-parse --git-dir >/dev/null 2>&1 || return 0

	set -- \
		commit.gpgSign=true \
		tag.gpgSign=true \
		gpg.format=ssh \
		"gpg.ssh.allowedSignersFile=$_allowed_signers"
	[ -z "$_signing_key" ] || set -- "$@" "user.signingKey=$_signing_key"

	_n=${GIT_CONFIG_COUNT:-0}
	for _config; do
		export "GIT_CONFIG_KEY_$_n=${_config%%=*}" "GIT_CONFIG_VALUE_$_n=${_config#*=}"
		_n=$((_n + 1))
	done
	export GIT_CONFIG_COUNT="$_n"
	unset _allowed_signers _signing_key _n _config
}

# use_jj_signing [allowed_signers [signing_key]]
#
# Signs revisions with SSH when they are pushed. allowed_signers defaults to
# ~/.ssh/allowed_signers, and a relative path is resolved against the project
# root. Does nothing when the allowed_signers file does not exist.
#
# Unlike use_git_signing, which only touches the environment, this writes the
# settings to the repo config on disk (.jj/repo/config.toml), so they persist
# even after the .envrc is gone.
use_jj_signing() {
	_signing_args "$@" || return 0
	has jj || return 0
	jj root >/dev/null 2>&1 || return 0

	jj config set --repo revsets.git-sign-on-push '~signed() & mine()'
	jj config set --repo signing.backend ssh
	jj config set --repo signing.backends.ssh.allowed-signers "$_allowed_signers"
	jj config set --repo signing.behavior drop
	[ -z "$_signing_key" ] || jj config set --repo signing.key "$_signing_key"
	jj config set --repo ui.show-cryptographic-signatures true
	unset _allowed_signers _signing_key
}

# _signing_args [allowed_signers [signing_key]]
#
# Resolves the shared signing arguments. Sets _allowed_signers to an absolute
# allowed_signers path, resolved against the project root and defaulting to
# ~/.ssh/allowed_signers, and _signing_key to the signing key (possibly empty).
# Fails when the allowed_signers file does not exist.
_signing_args() {
	_allowed_signers=${1:-~/.ssh/allowed_signers}
	_signing_key=${2:-}
	case $_allowed_signers in
	/*) ;;
	*) _allowed_signers=$PWD/$_allowed_signers ;;
	esac
	[ -f "$_allowed_signers" ] || {
		unset _allowed_signers _signing_key
		return 1
	}
}
