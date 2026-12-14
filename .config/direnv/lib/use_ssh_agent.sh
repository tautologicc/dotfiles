# use_ssh_agent [env_file]
#
# Points SSH_AUTH_SOCK at the ssh-agent recorded in env_file, which defaults
# to ~/.ssh/agent/env. Keeps that agent when it still answers, and otherwise
# starts a fresh one and records it.
use_ssh_agent() {
	has ssh-add || return 0
	has ssh-agent || return 0

	_env_file=${1:-~/.ssh/agent/env}

	# ssh-add -l answers with 0 when keys are loaded, 1 when none are, and
	# 2 when no agent is there (including when the env file is missing).
	SSH_AUTH_SOCK=$(sed -n 's/^SSH_AUTH_SOCK=\([^;]*\).*/\1/p' "$_env_file" 2>/dev/null)
	_ret=0
	SSH_AUTH_SOCK="$SSH_AUTH_SOCK" ssh-add -l >/dev/null 2>&1 || _ret=$?
	case $_ret in
	0 | 1) ;;
	*)
		(
			umask 077
			mkdir -p "$(dirname "$_env_file")"
			ssh-agent >"$_env_file"
		)
		;;
	esac

	SSH_AGENT_PID=$(sed -n 's/^SSH_AGENT_PID=\([^;]*\).*/\1/p' "$_env_file" 2>/dev/null)
	SSH_AUTH_SOCK=$(sed -n 's/^SSH_AUTH_SOCK=\([^;]*\).*/\1/p' "$_env_file" 2>/dev/null)
	export SSH_AGENT_PID SSH_AUTH_SOCK
	unset _env_file _ret
}
