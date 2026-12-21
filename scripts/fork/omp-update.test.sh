#!/usr/bin/env bash
# Runs only against a temporary local Git repository and shell executable fixtures.
set -euo pipefail

source_script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/omp-update"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export OMP_PATCH_BRANCH=patches/development
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export HOME="$work/home" XDG_DATA_HOME="$work/data path" XDG_CONFIG_HOME="$work/config"
export XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=GNOME DBUS_SESSION_BUS_ADDRESS=disabled:
mkdir -p "$HOME" "$XDG_CONFIG_HOME"
export REAL_CP="$(command -v cp)" REAL_CHMOD="$(command -v chmod)"
export REAL_MV="$(command -v mv)" REAL_CMP="$(command -v cmp)"
mkdir -p "$work/upstream" "$work/shims"
git init --quiet --initial-branch=main "$work/upstream"
git -C "$work/upstream" -c user.name=Fixture -c user.email=fixture@example.invalid \
	commit --quiet --allow-empty -m base
git -C "$work/upstream" tag v1.0.0
git clone --quiet "$work/upstream" "$work/repo"
git -C "$work/repo" remote rename origin upstream
git -C "$work/repo" switch --quiet -c patches/development
mkdir -p "$work/repo/scripts/fork" "$work/repo/packages/tui" "$work/repo/packages/coding-agent/dist"
git -C "$work/repo" config user.name Fixture
git -C "$work/repo" config user.email fixture@example.invalid
cp "$source_script" "$work/repo/scripts/fork/omp-update"
cp "$(dirname "$source_script")/install-kwin-bridge" "$work/repo/scripts/fork/"
cp -r "$(dirname "$source_script")/../../packages/kwin-bridge" "$work/repo/packages/"
head="$(git -C "$work/repo" rev-parse HEAD)"

cat >"$work/shims/bun" <<'SH'
#!/usr/bin/env bash
# The fixture has a built executable already. Never install dependencies or build.
exit 0
SH
cat >"$work/shims/operation" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
operation="${0##*/}"
staging=0
for arg in "$@"; do
	case "$arg" in "$FIXTURE_INSTALL_DIR"/.omp.update.*) staging=1 ;; esac
done
if [ "$staging" = 1 ]; then
	# Every staging operation must leave the live executable and its record alone.
	"$REAL_CMP" -- "$FIXTURE_OLD" "$FIXTURE_INSTALL_DIR/omp"
	[ "$(cat "$FIXTURE_STATE")" = previous-commit ]
	if [ "$operation" = cp ]; then
		[ "$(stat -c %a "${@: -1}")" = 600 ]
	fi
	if [ "$FAIL_OPERATION" = "$operation" ]; then
		if [ "$operation" = cp ]; then printf 'partial copy\n' >"${@: -1}"; fi
		exit 73
	fi
fi
if [ "$operation" = cmp ] && [ "$FAIL_OPERATION" = compare ]; then exit 74; fi
case "$operation" in
	cp) exec "$REAL_CP" "$@" ;;
	chmod) exec "$REAL_CHMOD" "$@" ;;
	mv) exec "$REAL_MV" "$@" ;;
	cmp) exec "$REAL_CMP" "$@" ;;
esac
exit 1
SH
chmod 755 "$work/shims/bun" "$work/shims/operation"
for operation in cp chmod mv cmp; do ln -s operation "$work/shims/$operation"; done

export FIXTURE_STATE="$work/repo/.git/omp-update-installed"
export FIXTURE_SMOKES="$work/smokes"
built="$work/repo/packages/coding-agent/dist/omp"
cat >"$built" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[ "$1" = --smoke-test ]
[ "$(cat "$FIXTURE_STATE")" = previous-commit ]
printf '%s\n' "$0" >>"$FIXTURE_SMOKES"
if [ "$FAIL_OPERATION" = installed-smoke ] && [ "$0" = "$FIXTURE_INSTALL_DIR/omp" ]; then exit 75; fi
SH
chmod 755 "$built"

for scenario in success cp chmod mv installed-smoke compare symlink existing-backup relative; do
	export FIXTURE_INSTALL_DIR="$work/$scenario install"
	if [ "$scenario" = relative ]; then FIXTURE_INSTALL_DIR="$work/repo"; fi
	export FIXTURE_OLD="$work/$scenario.old"
	mkdir -p "$FIXTURE_INSTALL_DIR"
	printf '#!/usr/bin/env bash\nexit 19\n' >"$FIXTURE_OLD"
	cp "$FIXTURE_OLD" "$FIXTURE_INSTALL_DIR/omp"
	chmod 755 "$FIXTURE_INSTALL_DIR/omp"
	if [ "$scenario" = symlink ]; then
		rm "$FIXTURE_INSTALL_DIR/omp"
		ln -s "$FIXTURE_OLD" "$FIXTURE_INSTALL_DIR/omp"
	fi
	backup_expected="$FIXTURE_OLD"
	if [ "$scenario" = existing-backup ]; then
		backup_expected="$work/first-upstream"
		printf 'first upstream binary\n' >"$backup_expected"
		cp "$backup_expected" "$FIXTURE_INSTALL_DIR/omp.upstream-backup"
	fi
	printf 'previous-commit\n' >"$FIXTURE_STATE"
	: >"$FIXTURE_SMOKES"
	# Hold the old inode open to detect truncation or writes through the live path.
	exec {old_fd}<"$FIXTURE_INSTALL_DIR/omp"
	install_path="$FIXTURE_INSTALL_DIR/omp"
	if [ "$scenario" = success ]; then install_path=""; fi
	if [ "$scenario" = relative ]; then install_path=omp; fi
	status=0
	PATH="$work/shims:$FIXTURE_INSTALL_DIR:$PATH" OMP_INSTALL_PATH="$install_path" \
		FAIL_OPERATION="$scenario" bash "$work/repo/scripts/fork/omp-update" --force --no-push \
		>"$work/$scenario.log" 2>&1 || status=$?
	case "$scenario" in
		success | symlink | existing-backup | relative)
			if [ "$status" != 0 ]; then cat "$work/$scenario.log"; exit 1; fi
			cmp -- "$built" "$FIXTURE_INSTALL_DIR/omp"
			[ ! -L "$FIXTURE_INSTALL_DIR/omp" ]
			[ "$(stat -c %a "$FIXTURE_INSTALL_DIR/omp")" = 755 ]
			[ "$(cat "$FIXTURE_STATE")" = "$head" ]
			printf '%s\n%s\n' "$built" "$FIXTURE_INSTALL_DIR/omp" >"$work/expected-smokes"
			cmp -- "$work/expected-smokes" "$FIXTURE_SMOKES"
			;;
		*)
			case "$scenario" in
				cp | chmod | mv) expected_status=73 ;;
				compare) expected_status=74 ;;
				installed-smoke) expected_status=75 ;;
			esac
			if [ "$status" != "$expected_status" ]; then cat "$work/$scenario.log"; exit 1; fi
			[ "$(cat "$FIXTURE_STATE")" = previous-commit ]
			case "$scenario" in
				cp | chmod | mv) cmp -- "$FIXTURE_OLD" "$FIXTURE_INSTALL_DIR/omp" ;;
			esac
			;;
	esac
	cmp -- "$FIXTURE_OLD" - <&"$old_fd"
	exec {old_fd}<&-
	cmp -- "$backup_expected" "$FIXTURE_INSTALL_DIR/omp.upstream-backup"
	shopt -s nullglob
	staged=("$FIXTURE_INSTALL_DIR"/.omp.update.*)
	shopt -u nullglob
	[ "${#staged[@]}" = 0 ]
	printf 'ok: %s\n' "$scenario"
done

plugin="$XDG_DATA_HOME/kwin/scripts/omp-kwin-bridge"
entry="$XDG_CONFIG_HOME/autostart/omp-kwin-bridge.desktop"
[[ ! -e $plugin && ! -e $entry ]]
if command -v kreadconfig6 >/dev/null && command -v kwriteconfig6 >/dev/null &&
	/usr/bin/python3 -I -c 'import dbus.service; from gi.repository import GLib' 2>/dev/null; then
	export XDG_CURRENT_DESKTOP=KDE FIXTURE_OLD="$built"
	update() {
		printf 'previous-commit\n' >"$FIXTURE_STATE"
		PATH="$work/shims:$FIXTURE_INSTALL_DIR:$PATH" FAIL_OPERATION=success OMP_INSTALL_PATH=omp \
			bash "$work/repo/scripts/fork/omp-update" --force --no-push
	}
	update
	kreadconfig6 --file kwinrc --group Plugins --key omp-kwin-bridgeEnabled --type bool
	[[ -f $entry ]]
	if command -v desktop-file-validate >/dev/null; then desktop-file-validate "$entry"; fi
	/usr/bin/python3 -I -c 'import shlex,sys; assert shlex.split(sys.argv[1]) == ["/usr/bin/python3","-I",sys.argv[2],"--session"]' \
		"$(kreadconfig6 --file "$entry" --group 'Desktop Entry' --key Exec)" "$plugin/observe.py"
	printf 'old\n' >"$plugin/contents/ui/main.qml"
	update
	for file in metadata.json contents/code/layout.js contents/ui/main.qml observe.py; do
		cmp "$work/repo/packages/kwin-bridge/$file" "$plugin/$file"
	done
	kwriteconfig6 --file kwinrc --group Plugins --key omp-kwin-bridgeEnabled --type bool false
	update
	[[ $(kreadconfig6 --file kwinrc --group Plugins --key omp-kwin-bridgeEnabled) = false ]]
	echo 'ok: KWin install, refresh and explicit disable'
fi
