function __pia_candidates
    set -l args (commandline -opc)
    set -e args[1]
    if not count $args >/dev/null
        string split ' ' 'setup update uninstall serve reload model mcp channel mail wake debounce completion emit storage backup clean migrate usage doctor logs status mcp-tools tasks jobs schedules wakes runs outbox events event-history --help --version -p'
        return
    end
    switch "$args[1]"
        case mail
            test (count $args) -eq 1; and printf '%s\n' setup status test remove
        case wake
            test (count $args) -eq 1; and printf '%s\n' status on off
        case debounce
            test (count $args) -eq 1; and printf '%s\n' reset --help
        case clean
            test (count $args) -eq 1; and echo --dry-run
        case usage
            if test "$args[-1]" = --role
                printf '%s\n' assistant worker wake
            else
                printf '%s\n' today yesterday week month 7d 30d all --role --model --json --help
            end
        case update
            test (count $args) -eq 1; and echo --check
        case completion
            test (count $args) -eq 1; and printf '%s\n' bash zsh fish
        case logs
            switch "$args[-1]"
                case -n --lines
                    printf '%s\n' 80 200 all
                case --since --until
                    printf '%s\n' today yesterday now
                case '*'
                    printf '%s\n' -n --lines --since --until --utc -f --follow --help
            end
        case channel
            switch (count $args)
                case 1
                    printf '%s\n' list telegram qq wechat --help
                case 2
                    switch "$args[2]"
                        case telegram
                            printf '%s\n' login enable disable unbind status mcp-tools tasks jobs schedules wakes runs outbox events event-history
                        case qq wechat
                            printf '%s\n' login enable disable unbind status mcp-tools tasks jobs schedules wakes runs outbox
                    end
            end
        case mcp
            if test (count $args) -eq 1
                printf '%s\n' list status inspect reconnect import add enable disable remove --help
            else if test (count $args) -eq 2; and contains -- "$args[2]" status inspect reconnect
                command pia __complete remove 2>/dev/null
            else if test (count $args) -eq 3; and test "$args[2]" = reconnect
                echo --channel
            else if test (count $args) -eq 3; and test "$args[2]" = import
                echo --replace
            else if test "$args[-1]" = --channel
                printf '%s\n' telegram qq wechat
            else if test "$args[-1]" = --replace
                command pia __complete remove 2>/dev/null
            else if test (count $args) -eq 2; and contains -- "$args[2]" enable disable remove
                command pia __complete "$args[2]" 2>/dev/null
            end
        case model
            if test (count $args) -eq 1
                printf '%s\n' add list inspect set refresh default status use thinking --help
                return
            else if test "$args[2]" = set; and test (count $args) -eq 3
                printf '%s\n' contextWindow maxTokens reasoning input thinkingLevelMap
                return
            end
            switch "$args[-1]"
                case --channel
                    printf '%s\n' telegram qq wechat
                    return
                case --role
                    printf '%s\n' assistant worker wake
                    return
            end
            set -l rest $args[3..]
            set -l has_value 0
            while count $rest >/dev/null
                if contains -- "$rest[1]" --role --channel
                    set -e rest[1]
                else
                    set has_value 1
                end
                set -e rest[1]
            end
            if test $has_value -eq 0; and not string match -q -- '-*' (commandline -ct)
                switch "$args[2]"
                    case inspect set
                        command pia __complete custom-models 2>/dev/null
                    case use default
                        contains -- worker $args; and echo auto
                        contains -- wake $args; and echo auto
                        command pia __complete models 2>/dev/null
                    case thinking
                        printf '%s\n' off minimal low medium high xhigh
                end
            end
            if contains -- "$args[2]" use status thinking; and not contains -- --channel $args
                echo --channel
            end
            if test "$args[2]" = use; and not contains -- --role $args
                echo --role
            end
    end
end
complete -c pia -f -a '(__pia_candidates)'
