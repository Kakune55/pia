#compdef pia
# Bash and Zsh use the same grammar. Only identifiers need a pia process.
_pia_candidates() {
  local cur=$1
  shift
  if (( $# == 0 )); then
    echo 'setup update uninstall serve reload model mcp channel mail wake debounce completion emit storage backup clean migrate usage doctor logs status mcp-tools tasks jobs schedules wakes runs outbox events event-history --help --version -p'
    return
  fi
  case "$1" in
    debounce) if (( $# == 1 )); then echo 'reset --help'; fi ;;
    clean) if (( $# == 1 )); then echo --dry-run; fi ;;
    usage) if [[ ${*##* } == --role ]]; then echo 'assistant worker wake'; else echo 'today yesterday week month 7d 30d all --role --model --json --help'; fi ;;
    update) if (( $# == 1 )); then echo --check; fi ;;
    completion) if (( $# == 1 )); then echo 'bash zsh fish'; fi ;;
    mail) if (( $# == 1 )); then echo 'setup status test remove'; fi ;;
    wake) if (( $# == 1 )); then echo 'status on off'; fi ;;
    logs)
      case "${*##* }" in
        -n|--lines) echo '80 200 all' ;;
        --since|--until) echo 'today yesterday now' ;;
        *) echo '-n --lines --since --until --utc -f --follow --help' ;;
      esac ;;
    channel)
      case "$#:${2-}" in
        1:) echo 'list telegram qq wechat --help' ;;
        2:telegram) echo 'login enable disable unbind status mcp-tools tasks jobs schedules wakes runs outbox events event-history' ;;
        2:qq|2:wechat) echo 'login enable disable unbind status mcp-tools tasks jobs schedules wakes runs outbox' ;;
      esac ;;
    mcp)
      case "$#:${2-}" in
        1:) echo 'list status inspect reconnect import add enable disable remove --help' ;;
        2:status|2:inspect|2:reconnect) command pia __complete remove 2>/dev/null ;;
        3:reconnect) echo --channel ;;
        4:reconnect) echo 'telegram qq wechat' ;;
        3:import) echo --replace ;;
        4:import) command pia __complete remove 2>/dev/null ;;
        2:enable|2:disable|2:remove) command pia __complete "$2" 2>/dev/null ;;
      esac ;;
    model)
      if (( $# == 1 )); then echo 'add list inspect set refresh default status use thinking --help'; return; fi
      if [[ $2 == set && $# == 3 ]]; then echo 'contextWindow maxTokens reasoning input thinkingLevelMap'; return; fi
      local action=$2 role='' channel='' value=''
      shift 2
      while (( $# )); do
        case "$1" in
          --channel) if (( $# == 1 )); then echo 'telegram qq wechat'; return; fi; channel=$2; shift ;;
          --role) if (( $# == 1 )); then echo 'assistant worker wake'; return; fi; role=$2; shift ;;
          *) value=$1 ;;
        esac
        shift
      done
      if [[ -z $value && $cur != -* ]]; then
        case "$action" in
          use|default) if [[ $role == worker || $role == wake ]]; then echo auto; fi; command pia __complete models 2>/dev/null ;;
          inspect|set) command pia __complete custom-models 2>/dev/null ;;
          thinking) echo 'off minimal low medium high xhigh' ;;
        esac
      fi
      if [[ -n $value || $cur == -* || $action == status ]]; then
        case "$action" in
          use|thinking|status) if [[ -z $channel ]]; then echo --channel; fi ;;
        esac
        if [[ $action == use && -z $role ]]; then echo --role; fi
      fi ;;
  esac
}

if [[ -n ${ZSH_VERSION-} ]]; then
  _pia() {
    local -a choices
    choices=(${=$(_pia_candidates "$PREFIX" "${(@)words[2,CURRENT-1]}")})
    compadd -- "${choices[@]}"
  }
  if [[ ${funcstack[1]-} == _pia ]]; then _pia; else compdef _pia pia; fi
else
  _pia() {
    local cur=${COMP_WORDS[COMP_CWORD]} candidate
    COMPREPLY=()
    for candidate in $(_pia_candidates "$cur" "${COMP_WORDS[@]:1:COMP_CWORD-1}"); do
      if [[ $candidate == "$cur"* ]]; then COMPREPLY+=("$candidate"); fi
    done
  }
  complete -F _pia pia
fi
