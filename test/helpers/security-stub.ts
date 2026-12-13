/**
 * The first lines of a shell stand-in for macOS `security`.
 *
 * `@tablation/client` stores a session with `security -i`, sending the
 * `add-generic-password` command as one line of double-quoted arguments on
 * stdin so the key never appears in a process listing. This turns that line
 * back into `$1`, `$2`, ... so the rest of the stub reads the same whether
 * the command came as arguments (find, delete) or on stdin (add).
 */
export const SECURITY_STDIN_ARGS = 'if [ "$1" = -i ]; then IFS= read -r line; line=$(printf \'%s\' "$line" | sed \'s/[$`]/\\\\&/g\'); eval "set -- $line"; fi';
