#!/bin/sh
# ============================================================================
# DSD - Dank Server Dashboard - one-line installer
#
#   curl -fsSL https://dsd.pskv.cc/install.sh | sh
#
# Built for low-power and old machines: DSD ships as a single static (musl)
# binary attached to each GitHub release. This script never compiles
# anything - it checks dependencies, downloads the prebuilt binary for
# your CPU architecture, verifies its SHA-256 checksum, installs it, and
# (optionally) registers a systemd service.
#
# The script is POSIX sh (works with dash/sh on minimal systems) and
# prints ASCII-only progress bars.
# ============================================================================
set -u

REPO=${DSD_REPO:-piskevalee-cpu/dsd}
TAG=${DSD_VERSION:-}
PREFIX=${DSD_PREFIX:-}
STATE_DIR=${DSD_STATE_DIR:-}
PORT=${DSD_PORT:-8440}
BIND_HOST=${DSD_HOST:-0.0.0.0}
TOKEN=${DSD_GITHUB_TOKEN:-${GH_TOKEN:-}}
ASSUME_YES=0
DRY_RUN=0
UNINSTALL=0
SERVICE_MODE=auto          # auto | yes | no
TOTAL_STEPS=11
STEP_NO=0
NEED_SUDO=0
APT_UPDATED=0
MISSING=""
IS_ROOT=0
if [ "$(id -u 2>/dev/null || echo 1000)" = "0" ]; then IS_ROOT=1; fi

# NixOS: /etc is generated from configuration.nix into the read-only Nix
# store, so systemd units cannot be written to /etc/systemd/system (or
# enabled) imperatively. Service mode emits a declarative snippet instead.
OS_RELEASE_FILE=${DSD_OS_RELEASE:-/etc/os-release}
IS_NIXOS=0
if [ -r "$OS_RELEASE_FILE" ] && grep -q '^ID=nixos' "$OS_RELEASE_FILE" 2>/dev/null; then
    IS_NIXOS=1
fi

usage() {
    cat <<'EOF'
DSD - Dank Server Dashboard - one-line installer

  curl -fsSL https://dsd.pskv.cc/install.sh | sh

Built for low-power and old machines: DSD ships as a single static (musl)
binary attached to each GitHub release. This script never compiles
anything - it checks dependencies, downloads the prebuilt binary for
your CPU architecture, verifies its SHA-256 checksum, installs it, and
(optionally) registers a systemd service.

Options:
  --dry-run            print everything that would happen, change nothing
  --yes, -y            non-interactive: accept recommended defaults
  --version <ver>      install a specific release (e.g. 0.1.4 or v0.1.4)
  --repo <owner/name>  GitHub repository (default: piskevalee-cpu/dsd)
  --prefix <dir>       binary install dir (default: /usr/local/bin for
                       root/sudo/service, else ~/.local/bin)
  --state-dir <dir>    data dir for db + stacks (default: /var/lib/dsd
                       for the service, else ~/.local/share/dsd)
  --port <port>        listen port 1-65535 (default: 8440)
  --host <addr>        listen address (default: 0.0.0.0)
  --service            install + start/restart the systemd service (default
                       when systemd and sudo/root are available)
  --no-service         install the binary only, print the run command
  --uninstall          remove the binary and systemd unit (data is kept)
  -h, --help           show this help

Environment:
  DSD_GITHUB_TOKEN / GH_TOKEN   token for private repos (optional)
  DSD_VERSION, DSD_REPO, DSD_PREFIX, DSD_STATE_DIR, DSD_PORT, DSD_HOST
  DSD_ASK_STDIN=1               read prompt answers from stdin (tests)
  DSD_OS_RELEASE=<file>         os-release file to inspect (default /etc/os-release)
EOF
}

# ----------------------------------------------------------------- palette
# Pure ASCII source emitting UTF-8 block/box glyphs matching DSD's squared
# monochrome + blue design language. Non-TTY output falls back to plain ASCII
# unless DSD_PIXEL=1 is set.
USE_COLOR=0
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then USE_COLOR=1; fi
USE_PIXEL=$USE_COLOR
if [ "${DSD_PIXEL:-}" = "1" ]; then USE_PIXEL=1; fi
if [ "${DSD_PIXEL:-}" = "0" ]; then USE_PIXEL=0; fi

_BLK='\342\226\210'   # U+2588 FULL BLOCK
_SHD='\342\226\223'   # U+2593 DARK SHADE
_MED='\342\226\222'   # U+2592 MEDIUM SHADE
_LIT='\342\226\221'   # U+2591 LIGHT SHADE
_SQ='\342\226\240'    # U+25A0 BLACK SQUARE
_SQE='\342\226\241'   # U+25A1 WHITE SQUARE
_PX_H='\342\224\200'  # U+2500 BOX HORIZONTAL
_PX_V='\342\224\202'  # U+2502 BOX VERTICAL
_PX_TL='\342\224\214' # U+250C BOX TOP-LEFT
_PX_TR='\342\224\220' # U+2510 BOX TOP-RIGHT
_PX_BL='\342\224\224' # U+2514 BOX BOTTOM-LEFT
_PX_BR='\342\224\230' # U+2518 BOX BOTTOM-RIGHT
_PX_ML='\342\224\234' # U+251C BOX MID-LEFT
_PX_MR='\342\224\244' # U+2524 BOX MID-RIGHT

if [ "$USE_COLOR" = 1 ]; then
    _W='\033[38;2;255;255;255m'
    _LT='\033[38;2;239;239;239m'
    _LG='\033[38;2;204;204;204m'
    _LD='\033[38;2;65;65;65m'
    _SUB='\033[38;2;179;179;179m'
    _DIM='\033[38;2;140;140;140m'
    _RULE='\033[38;2;58;58;58m'
    _BLUE='\033[38;2;37;99;235m'
    _BLUE_HI='\033[38;2;96;165;250m'
    _GREEN='\033[38;2;62;163;118m'
    _AMBER='\033[38;2;224;165;66m'
    _RED='\033[38;2;229;72;77m'
    _R='\033[0m'
else
    _W=''; _LT=''; _LG=''; _LD=''; _SUB=''; _DIM=''; _RULE=''
    _BLUE=''; _BLUE_HI=''; _GREEN=''; _AMBER=''; _RED=''; _R=''
fi

repeat_ch() {  # $1 = glyph/escape, $2 = count
    _rc_g=$1; _rc_n=$2; _rc_out=""
    while [ "$_rc_n" -gt 0 ]; do _rc_out="${_rc_out}${_rc_g}"; _rc_n=$((_rc_n - 1)); done
    printf '%s' "$_rc_out"
}

px_rule() {  # $1 = width (default 62)
    _pw=${1:-62}
    if [ "$USE_PIXEL" = 1 ]; then
        printf "${_RULE}%b${_R}\n" "$(repeat_ch "$_PX_H" "$_pw")"
    else
        printf '%s\n' "$(repeat_ch '-' "$_pw")"
    fi
}

px_box_top() {  # $1 = inner width (default 60)
    _bw=${1:-60}
    if [ "$USE_PIXEL" = 1 ]; then
        printf "${_RULE}${_PX_TL}%b${_PX_TR}${_R}\n" "$(repeat_ch "$_PX_H" "$_bw")"
    fi
}

px_box_mid() {  # $1 = inner width (default 60)
    _bw=${1:-60}
    if [ "$USE_PIXEL" = 1 ]; then
        printf "${_RULE}${_PX_ML}%b${_PX_MR}${_R}\n" "$(repeat_ch "$_PX_H" "$_bw")"
    fi
}

px_box_bot() {  # $1 = inner width (default 60)
    _bw=${1:-60}
    if [ "$USE_PIXEL" = 1 ]; then
        printf "${_RULE}${_PX_BL}%b${_PX_BR}${_R}\n" "$(repeat_ch "$_PX_H" "$_bw")"
    fi
}

log()  {
    if [ "$USE_PIXEL" = 1 ]; then
        case $1 in
            "  "*) printf "${_RULE}${_PX_V}${_R} ${_SUB}%s${_R}\n" "${1#  }" ;;
            "")    printf '\n' ;;
            *)     printf "${_W}%s${_R}\n" "$*" ;;
        esac
    else
        printf '%s\n' "$*"
    fi
}
warn() {
    if [ "$USE_PIXEL" = 1 ]; then
        printf "${_AMBER}${_SQ}${_R} ${_AMBER}warning:${_R} %s\n" "$*" >&2
    else
        printf 'warning: %s\n' "$*" >&2
    fi
}
die()  {
    if [ "$USE_PIXEL" = 1 ]; then
        printf "${_RED}${_SQ}${_R} ${_RED}error:${_R} %s\n" "$*" >&2
    else
        printf 'error: %s\n' "$*" >&2
    fi
    exit 1
}

have() { command -v "$1" >/dev/null 2>&1; }

# ------------------------------------------------------------- tailscale ip
detect_tailscale_ip() {
    _ts_ip=""
    if [ -n "${DSD_TAILSCALE_IP:-}" ]; then
        _ts_ip=$DSD_TAILSCALE_IP
    elif have tailscale; then
        _ts_ip=$(tailscale ip -4 2>/dev/null | head -n 1 | tr -d ' \t\r\n') || _ts_ip=""
    fi
    if [ -z "$_ts_ip" ] && have ip; then
        _ts_ip=$(ip -4 addr show dev tailscale0 2>/dev/null | awk '/inet / {sub(/\/.*/, "", $2); print $2; exit}') || _ts_ip=""
    fi
    case $_ts_ip in
        [0-9]*.[0-9]*.[0-9]*.[0-9]*) printf '%s' "$_ts_ip" ;;
        *) return 1 ;;
    esac
}

detect_lan_ip() {
    _lan_ip=""
    if have ip; then
        _lan_ip=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}') || _lan_ip=""
    fi
    if [ -z "$_lan_ip" ] && have hostname; then
        _lan_ip=$(hostname -I 2>/dev/null | awk '{print $1}') || _lan_ip=""
    fi
    case $_lan_ip in
        [0-9]*.[0-9]*.[0-9]*.[0-9]*) printf '%s' "$_lan_ip" ;;
        *) return 1 ;;
    esac
}

print_qr() {  # $1 = url
    _qr_url=$1
    if ! have qrencode; then
        if [ "$USE_PIXEL" = 1 ]; then
            printf "  ${_DIM}${_SQE} QR code:${_R} ${_DIM}install qrencode to print a scannable link${_R}\n"
        else
            log "  QR code:   install qrencode to print a scannable link"
        fi
        return 0
    fi
    if [ "$USE_PIXEL" = 1 ]; then
        printf '\n'
        printf "  ${_BLUE}${_SQ}${_R} ${_DIM}Scan to open${_R} ${_BLUE_HI}%s${_R}\n\n" "$_qr_url"
        qrencode -t UTF8 -m 1 -o - "$_qr_url" 2>/dev/null | sed 's/^/  /' || true
        printf '\n'
    else
        log ""
        log "  Scan to open $_qr_url:"
        qrencode -t ASCII -m 1 -o - "$_qr_url" 2>/dev/null | sed 's/^/  /' || true
    fi
}

# ---------------------------------------------------------------- progress
bar_str() {  # $1 = filled cells, $2 = empty cells
    if [ "$USE_PIXEL" = 1 ]; then
        printf "${_BLUE}%b${_RULE}%b${_R}" "$(repeat_ch "$_BLK" "$1")" "$(repeat_ch "$_LIT" "$2")"
    else
        _f=$1; _e=$2; _out=""
        while [ "$_f" -gt 0 ]; do _out="${_out}#"; _f=$((_f - 1)); done
        while [ "$_e" -gt 0 ]; do _out="${_out}-"; _e=$((_e - 1)); done
        printf '%s' "$_out"
    fi
}

step() {  # $1 = label
    STEP_NO=$((STEP_NO + 1))
    _filled=$((STEP_NO * 20 / TOTAL_STEPS))
    _empty=$((20 - _filled))
    if [ "$USE_PIXEL" = 1 ]; then
        _pad_no=$(printf '%02d' "$STEP_NO")
        printf "\n%b ${_DIM}%s/%d${_R} ${_W}%s${_R}\n" "$(bar_str "$_filled" "$_empty")" "$_pad_no" "$TOTAL_STEPS" "$1"
    else
        printf '[%s] %d/%d %s\n' "$(bar_str "$_filled" "$_empty")" "$STEP_NO" "$TOTAL_STEPS" "$1"
    fi
}

# ---------------------------------------------------------------- commands
# run <cmd...>: in dry-run mode, print instead of executing.
run() {
    if [ "$DRY_RUN" = 1 ]; then
        printf '[dry-run]'
        for _a in "$@"; do printf ' %s' "$_a"; done
        printf '\n'
        return 0
    fi
    printf '+'
    for _a in "$@"; do printf ' %s' "$_a"; done
    printf '\n'
    "$@"
}

# ask_yn <question> <default y|n>: returns 0 for yes, 1 for no.
ask_yn() {
    _q=$1; _def=$2
    if [ "$ASSUME_YES" = 1 ]; then return 0; fi
    _ans=""
    case $_def in y) _hint="[Y/n]" ;; *) _hint="[y/N]" ;; esac
    if [ "${DSD_ASK_STDIN:-0}" = 1 ]; then
        printf '%s %s ' "$_q" "$_hint"
        read -r _ans || _ans=""
    elif { exec 9</dev/tty; } 2>/dev/null; then
        printf '%s %s ' "$_q" "$_hint" >/dev/tty
        read -r _ans <&9 || _ans=""
        exec 9<&-
    else
        printf '%s %s (non-interactive: using default)\n' "$_q" "$_hint" >&2
    fi
    case $_ans in
        y|Y|yes|YES) return 0 ;;
        n|N|no|NO)   return 1 ;;
        *)           [ "$_def" = y ] ;;
    esac
}

# ------------------------------------------------------------------- sudo
if [ -n "${DSD_SUDO+x}" ]; then
    SUDO=$DSD_SUDO
elif [ "$IS_ROOT" = 1 ]; then
    SUDO=""
elif have sudo; then
    SUDO=sudo
else
    SUDO=""
fi

# ------------------------------------------------------------ package mgr
PM=none
detect_pm() {
    if have apt-get; then PM=apt
    elif have dnf; then PM=dnf
    elif have yum; then PM=yum
    elif have pacman; then PM=pacman
    elif have apk; then PM=apk
    elif have zypper; then PM=zypper
    elif have brew; then PM=brew
    else PM=none; fi
}

pkg_name() {  # $1 = logical dependency -> distro package name
    case $PM in
        brew)
            case $1 in
                tar) echo "gnu-tar" ;;
                *)   echo "$1" ;;
            esac
            ;;
        *) echo "$1" ;;
    esac
}

pm_install() {  # $@ = package names (word splitting intentional below)
    if [ "$IS_ROOT" = 0 ] && [ "$PM" != brew ] && [ -z "$SUDO" ]; then
        die "sudo is not installed and you are not root - cannot install packages automatically. Install: $*"
    fi
    case $PM in
        apt)
            if [ "$APT_UPDATED" = 0 ]; then
                run $SUDO apt-get update || die "apt-get update failed - check your network and try again."
                APT_UPDATED=1
            fi
            # shellcheck disable=SC2086
            run $SUDO apt-get install -y --no-install-recommends "$@" || die "apt-get install failed."
            ;;
        dnf) run $SUDO dnf install -y "$@" || die "dnf install failed." ;;
        yum) run $SUDO yum install -y "$@" || die "yum install failed." ;;
        pacman)
            if [ -d /var/lib/pacman/sync ] && [ -z "$(ls -A /var/lib/pacman/sync 2>/dev/null)" ]; then
                # Empty sync db on fresh container/install; refresh before installing.
                run $SUDO pacman -Sy --needed --noconfirm "$@" || die "pacman install failed."
            else
                # Avoid partial upgrade (-Sy without -u) on Arch-based systems.
                run $SUDO pacman -S --needed --noconfirm "$@" || die "pacman install failed (if outdated, run 'pacman -Syu' first)."
            fi
            ;;
        apk) run $SUDO apk add --no-cache "$@" || die "apk add failed." ;;
        zypper) run $SUDO zypper --non-interactive install "$@" || die "zypper install failed." ;;
        brew) run brew install "$@" || die "brew install failed." ;;
        *) die "No supported package manager found (apt/dnf/yum/pacman/apk/zypper/brew). Install the missing dependencies manually: $MISSING" ;;
    esac
}

has_ca_certs() {
    # Allow tests / custom environments to override or skip cert probing.
    if [ "${DSD_SKIP_CA_CHECK:-0}" = 1 ]; then return 0; fi
    if [ -n "${SSL_CERT_FILE:-}" ] && [ -r "$SSL_CERT_FILE" ]; then return 0; fi
    for _ca in \
        /etc/ssl/certs/ca-certificates.crt \
        /etc/pki/tls/certs/ca-bundle.crt \
        /etc/ssl/cert.pem \
        /etc/ssl/ca-bundle.pem \
        /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem; do
        [ -s "$_ca" ] && return 0
    done
    return 1
}

missing_deps() {  # prints space-separated missing logical deps, may be empty
    _m=""
    if ! have curl && ! have wget; then _m="$_m curl"; fi
    if ! have tar; then _m="$_m tar"; fi
    if ! have gzip; then _m="$_m gzip"; fi
    if ! have sha256sum && ! have shasum; then _m="$_m coreutils"; fi
    if [ "$(uname -s 2>/dev/null || echo Linux)" = "Linux" ] && ! has_ca_certs; then
        _m="$_m ca-certificates"
    fi
    printf '%s' "$_m"
}

warn_optional_deps() {
    if ! have curl; then
        warn "curl is not installed (wget fallback will be used). Note: DSD's in-GUI Tailscale installer requires curl."
    fi
    if ! have systemctl; then
        warn "no systemd found (systemctl). DSD will be installed in manual mode; start it with the printed command, or add it to your init system."
    fi
}

os_release_field() {  # $1 = key from /etc/os-release (ID, ID_LIKE, VERSION_CODENAME)
    [ -r "$OS_RELEASE_FILE" ] || return 0
    awk -F= -v k="$1" '
        $1 == k {
            v = substr($0, length(k) + 2)
            sub(/^"/, "", v); sub(/"$/, "", v)
            sub(/^'\''/, "", v); sub(/'\''$/, "", v)
            print v
            exit
        }
    ' "$OS_RELEASE_FILE"
}

is_dnf5() {
    have dnf && dnf --version 2>/dev/null | head -n 1 | grep -qi 'dnf5'
}

install_docker_apt() {  # $1 = debian | ubuntu | raspbian
    _repo_os=$1
    _codename=$(os_release_field VERSION_CODENAME)
    if [ -z "$_codename" ] && have lsb_release; then
        _codename=$(lsb_release -cs 2>/dev/null || echo "")
    fi
    [ -n "$_codename" ] || { warn "cannot determine distro VERSION_CODENAME for Docker apt repo."; return 1; }
    _dpkg_arch=$(dpkg --print-architecture 2>/dev/null || echo "")
    [ -n "$_dpkg_arch" ] || { warn "cannot determine dpkg architecture for Docker apt repo."; return 1; }

    # Remove conflicting distro packages if present (non-fatal).
    for _pkg in docker.io docker-doc docker-compose docker-compose-v2 podman-docker containerd runc; do
        # shellcheck disable=SC2086
        run $SUDO apt-get remove -y "$_pkg" >/dev/null 2>&1 || true
    done

    if [ "$APT_UPDATED" = 0 ]; then
        # shellcheck disable=SC2086
        run $SUDO apt-get update || return 1
        APT_UPDATED=1
    fi
    # shellcheck disable=SC2086
    run $SUDO apt-get install -y --no-install-recommends ca-certificates curl || return 1
    # shellcheck disable=SC2086
    run $SUDO install -m 0755 -d /etc/apt/keyrings || return 1
    # shellcheck disable=SC2086
    run $SUDO curl -fsSL "https://download.docker.com/linux/$_repo_os/gpg" -o /etc/apt/keyrings/docker.asc || return 1
    # shellcheck disable=SC2086
    run $SUDO chmod a+r /etc/apt/keyrings/docker.asc || return 1

    _src="deb [arch=$_dpkg_arch signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$_repo_os $_codename stable"
    if [ "$DRY_RUN" = 1 ]; then
        printf '[dry-run] write /etc/apt/sources.list.d/docker.list: %s\n' "$_src"
    else
        # shellcheck disable=SC2086
        printf '%s\n' "$_src" | $SUDO tee /etc/apt/sources.list.d/docker.list >/dev/null || return 1
    fi
    # shellcheck disable=SC2086
    run $SUDO apt-get update || return 1
    # shellcheck disable=SC2086
    run $SUDO apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
}

install_docker_dnf() {  # $1 = fedora | rhel
    _repo_os=$1
    _repo_url="https://download.docker.com/linux/$_repo_os/docker-ce.repo"

    # Remove old/conflicting Docker packages if present (non-fatal).
    for _pkg in docker docker-client docker-client-latest docker-common docker-latest docker-latest-logrotate docker-logrotate docker-selinux docker-engine-selinux docker-engine; do
        # shellcheck disable=SC2086
        run $SUDO dnf remove -y "$_pkg" >/dev/null 2>&1 || true
    done

    # shellcheck disable=SC2086
    run $SUDO dnf install -y dnf-plugins-core || return 1
    if is_dnf5; then
        # shellcheck disable=SC2086
        run $SUDO dnf config-manager addrepo --from-repofile="$_repo_url" || return 1
    else
        # shellcheck disable=SC2086
        run $SUDO dnf config-manager --add-repo "$_repo_url" || return 1
    fi
    # shellcheck disable=SC2086
    run $SUDO dnf install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
}

install_docker_engine() {
    _id=$(os_release_field ID | tr 'A-Z' 'a-z')
    _like=$(os_release_field ID_LIKE | tr 'A-Z' 'a-z')
    case $_id in
        raspbian)
            install_docker_apt raspbian
            ;;
        debian)
            install_docker_apt debian
            ;;
        ubuntu)
            install_docker_apt ubuntu
            ;;
        fedora)
            install_docker_dnf fedora
            ;;
        rhel|centos|rocky|almalinux)
            install_docker_dnf rhel
            ;;
        arch|archarm|cachyos|endeavouros|manjaro)
            pm_install docker docker-compose
            ;;
        *)
            if [ "$PM" = apt ]; then
                case " $_like " in
                    *" ubuntu "*) install_docker_apt ubuntu ;;
                    *" raspbian "*) install_docker_apt raspbian ;;
                    *) install_docker_apt debian ;;
                esac
            elif [ "$PM" = dnf ]; then
                case " $_like " in
                    *" fedora "*) install_docker_dnf fedora ;;
                    *) install_docker_dnf rhel ;;
                esac
            elif [ "$PM" = pacman ]; then
                pm_install docker docker-compose
            else
                warn "automatic Docker install is not implemented for '$_id' ($PM). Install Docker manually."
                return 1
            fi
            ;;
    esac
}

install_podman_engine() {
    case $PM in
        apt)
            if [ "$APT_UPDATED" = 0 ]; then
                # shellcheck disable=SC2086
                run $SUDO apt-get update || return 1
                APT_UPDATED=1
            fi
            # shellcheck disable=SC2086
            run $SUDO apt-get install -y podman
            ;;
        dnf|yum)
            # shellcheck disable=SC2086
            run $SUDO "$PM" install -y podman
            ;;
        pacman)
            pm_install podman
            ;;
        *)
            warn "automatic Podman install is not implemented for package manager '$PM'. Install Podman manually."
            return 1
            ;;
    esac
}

ensure_container_engines() {
    detect_pm
    _have_docker=0; have docker && _have_docker=1
    _have_podman=0; have podman && _have_podman=1
    if [ "$_have_docker" = 1 ] && [ "$_have_podman" = 1 ]; then
        log "  container engines ok: docker, podman"
        return 0
    fi
    if [ "$_have_docker" = 1 ]; then
        log "  docker is already installed"
    fi
    if [ "$_have_podman" = 1 ]; then
        log "  podman is already installed"
    fi
    if [ "$PM" = none ]; then
        warn "no supported package manager found for automatic Docker/Podman install."
        return 0
    fi
    if [ "$IS_ROOT" = 0 ] && [ -z "$SUDO" ]; then
        warn "sudo is not available - skipping Docker/Podman installation prompts."
        return 0
    fi
    if [ "$DRY_RUN" = 1 ]; then
        [ "$_have_docker" = 0 ] && log "  [dry-run] would prompt to install Docker (official repo for $(os_release_field ID || echo "$PM")) and then ask to start docker.service"
        [ "$_have_podman" = 0 ] && log "  [dry-run] would prompt to install Podman via $PM"
        return 0
    fi

    if [ "$_have_docker" = 0 ]; then
        if ask_yn "  Docker is not installed. Install Docker now?" n; then
            if install_docker_engine; then
                log "  Docker installed successfully."
                if have systemctl; then
                    if ask_yn "  Start and enable the Docker service now?" y; then
                        # shellcheck disable=SC2086
                        if run $SUDO systemctl enable --now docker; then
                            log "  docker.service started and enabled."
                        else
                            warn "failed to start docker.service - check: systemctl status docker"
                        fi
                    else
                        log "  skipped starting docker.service (start later with: sudo systemctl enable --now docker)"
                    fi
                fi
            else
                warn "Docker installation failed - continuing DSD install without Docker."
            fi
        fi
    fi

    if [ "$_have_podman" = 0 ]; then
        if ask_yn "  Podman is not installed. Install Podman now?" n; then
            if install_podman_engine; then
                log "  Podman installed successfully."
            else
                warn "Podman installation failed - continuing DSD install without Podman."
            fi
        fi
    fi
}

ensure_deps() {
    MISSING=$(missing_deps)
    if [ -z "$MISSING" ]; then
        _dl="wget"
        have curl && _dl="curl"
        _sha="shasum"
        have sha256sum && _sha="sha256sum"
        log "  dependencies ok: $_dl, tar, gzip, $_sha"
    else
        detect_pm
        log "  missing required dependencies:$MISSING"
        if [ "$DRY_RUN" = 1 ]; then
            warn "dry-run: would offer to install:$MISSING via $PM"
            warn_optional_deps
            return 0
        fi
        if [ "$PM" = none ]; then
            if [ "$IS_NIXOS" = 1 ]; then
                die "Missing required dependencies:$MISSING - on NixOS provide them with: nix-shell -p curl gnutar gzip coreutils --run 'curl -fsSL https://dsd.pskv.cc/install.sh | sh' (or add them to environment.systemPackages and re-run)."
            fi
            die "Missing required dependencies:$MISSING - please install them with your package manager and re-run."
        fi
        if ask_yn "  Install missing dependencies ($MISSING) with $PM?" n; then
            _pkgs=""
            for _d in $MISSING; do _pkgs="$_pkgs $(pkg_name "$_d")"; done
            # shellcheck disable=SC2086
            pm_install $_pkgs
            MISSING=$(missing_deps)
            [ -z "$MISSING" ] || die "Dependencies still missing after install:$MISSING - please install them manually and re-run."
            log "  dependencies installed."
        else
            die "Missing required dependencies:$MISSING - install them and re-run, or use a machine that has curl/wget, tar, gzip, ca-certificates and coreutils."
        fi
    fi
    warn_optional_deps
}

# ---------------------------------------------------------------- fetching
# fetch_file <url> <outfile> [accept_header]
# curl is preferred (handles cross-origin redirect auth stripping for GitHub
# private release assets cleanly); wget is fallback for public repos.
fetch_file() {
    _url=$1; _out=$2; _accept=${3:-}
    if have curl; then
        if [ -n "$TOKEN" ] && [ -n "$_accept" ]; then
            curl -fL --progress-bar -H "Authorization: Bearer $TOKEN" -H "Accept: $_accept" -o "$_out" "$_url"
        elif [ -n "$TOKEN" ]; then
            curl -fL --progress-bar -H "Authorization: Bearer $TOKEN" -o "$_out" "$_url"
        elif [ -n "$_accept" ]; then
            curl -fL --progress-bar -H "Accept: $_accept" -o "$_out" "$_url"
        else
            curl -fL --progress-bar -o "$_out" "$_url"
        fi
    elif have wget; then
        if [ -n "$TOKEN" ] && [ -n "$_accept" ]; then
            wget --header="Authorization: Bearer $TOKEN" --header="Accept: $_accept" -O "$_out" "$_url"
        elif [ -n "$TOKEN" ]; then
            wget --header="Authorization: Bearer $TOKEN" -O "$_out" "$_url"
        elif [ -n "$_accept" ]; then
            wget --header="Accept: $_accept" -O "$_out" "$_url"
        else
            wget -O "$_out" "$_url"
        fi
    else
        die "no curl or wget available to download with."
    fi
}

fetch_stdout() {  # $1 = url -> stdout
    _url=$1
    if have curl; then
        if [ -n "$TOKEN" ]; then
            curl -fsSL -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json" "$_url"
        else
            curl -fsSL -H "Accept: application/vnd.github+json" "$_url"
        fi
    elif have wget; then
        if [ -n "$TOKEN" ]; then
            wget -q --header="Authorization: Bearer $TOKEN" --header="Accept: application/vnd.github+json" -O - "$_url"
        else
            wget -q --header="Accept: application/vnd.github+json" -O - "$_url"
        fi
    else
        die "no curl or wget available to download with."
    fi
}

# ----------------------------------------------------------- JSON helpers
# Handles both pretty-printed and single-line minified GitHub release JSON
# without greedy regexes matching across asset objects.
json_tag_name() {  # stdin = release JSON -> prints tag_name
    awk '
        { buf = buf $0 " " }
        END {
            if (match(buf, /"tag_name"[[:space:]]*:[[:space:]]*"[^"]*"/)) {
                s = substr(buf, RSTART, RLENGTH)
                sub(/^"tag_name"[[:space:]]*:[[:space:]]*"/, "", s)
                sub(/"$/, "", s)
                print s
            }
        }
    '
}

json_asset_field() {  # $1 = exact asset name, $2 = field (url|browser_download_url), stdin = release JSON
    awk -v target="$1" -v field="$2" '
        { buf = buf $0 " " }
        END {
            # Locate the top-level "assets" array, then split into depth-1 asset
            # objects so nested objects (like "uploader": {...}) stay intact.
            if (!match(buf, /"assets"[[:space:]]*:[[:space:]]*\[/)) exit 0
            s = substr(buf, RSTART + RLENGTH)
            len = length(s)
            depth = 0
            in_str = 0
            esc = 0
            obj = ""
            for (i = 1; i <= len; i++) {
                ch = substr(s, i, 1)
                if (in_str) {
                    if (depth >= 1) obj = obj ch
                    if (esc) { esc = 0 }
                    else if (ch == "\\") { esc = 1 }
                    else if (ch == "\"") { in_str = 0 }
                    continue
                }
                if (ch == "\"") {
                    in_str = 1
                    if (depth >= 1) obj = obj ch
                    continue
                }
                if (ch == "{") {
                    depth++
                    if (depth == 1) { obj = "{" }
                    else { obj = obj ch }
                } else if (ch == "}") {
                    if (depth == 1) {
                        obj = obj "}"
                        if (match(obj, /"name"[[:space:]]*:[[:space:]]*"[^"]*"/)) {
                            nm = substr(obj, RSTART, RLENGTH)
                            sub(/^"name"[[:space:]]*:[[:space:]]*"/, "", nm)
                            sub(/"$/, "", nm)
                            if (nm == target) {
                                pat = "\"" field "\"[[:space:]]*:[[:space:]]*\"[^\"]*\""
                                if (match(obj, pat)) {
                                    val = substr(obj, RSTART, RLENGTH)
                                    sub("^\"" field "\"[[:space:]]*:[[:space:]]*\"", "", val)
                                    sub(/"$/, "", val)
                                    print val
                                    exit 0
                                }
                            }
                        }
                        obj = ""
                    } else if (depth > 1) {
                        obj = obj ch
                    }
                    if (depth > 0) depth--
                } else if (ch == "]" && depth == 0) {
                    exit 0
                } else if (depth >= 1) {
                    obj = obj ch
                }
            }
        }
    '
}

# ------------------------------------------------------------------- args
while [ $# -gt 0 ]; do
    case $1 in
        --dry-run) DRY_RUN=1 ;;
        --yes|-y) ASSUME_YES=1 ;;
        --service) SERVICE_MODE=yes ;;
        --no-service) SERVICE_MODE=no ;;
        --uninstall) UNINSTALL=1 ;;
        --prefix) shift; [ $# -gt 0 ] || die "--prefix needs a value."; PREFIX=$1 ;;
        --prefix=*) PREFIX=${1#*=} ;;
        --state-dir) shift; [ $# -gt 0 ] || die "--state-dir needs a value."; STATE_DIR=$1 ;;
        --state-dir=*) STATE_DIR=${1#*=} ;;
        --port) shift; [ $# -gt 0 ] || die "--port needs a value."; PORT=$1 ;;
        --port=*) PORT=${1#*=} ;;
        --host) shift; [ $# -gt 0 ] || die "--host needs a value."; BIND_HOST=$1 ;;
        --host=*) BIND_HOST=${1#*=} ;;
        --version) shift; [ $# -gt 0 ] || die "--version needs a value."; TAG=$1 ;;
        --version=*) TAG=${1#*=} ;;
        --repo) shift; [ $# -gt 0 ] || die "--repo needs a value."; REPO=$1 ;;
        --repo=*) REPO=${1#*=} ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown option: $1 (try --help)" ;;
    esac
    shift
done

case $PORT in
    ''|*[!0-9]*) die "invalid port: $PORT (expected 1-65535)" ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    die "invalid port: $PORT (expected 1-65535)"
fi

# ------------------------------------------------------------ architecture
ARCH_RAW=$(uname -m 2>/dev/null || echo unknown)
case $ARCH_RAW in
    x86_64|amd64) ASSET_ARCH=x86_64 ;;
    aarch64|arm64) ASSET_ARCH=aarch64 ;;
    armv7l|armv7|armhf) ASSET_ARCH=armv7 ;;
    *)
        die "unsupported architecture: $ARCH_RAW (supported: x86_64, aarch64, armv7; i386/i686 and armv6 need a custom build - see the repository README)."
        ;;
esac

# Service-or-manual decision (needed early: it picks default paths).
WANT_SERVICE=0
case $SERVICE_MODE in
    yes) WANT_SERVICE=1 ;;
    no)  WANT_SERVICE=0 ;;
    auto)
        if have systemctl && { [ "$IS_ROOT" = 1 ] || [ -n "$SUDO" ]; }; then
            WANT_SERVICE=1
        fi
        ;;
esac

# ------------------------------------------------------------ prefix/state
resolve_prefix() {
    if [ -z "$PREFIX" ]; then
        if [ "$IS_NIXOS" = 1 ] && [ ! -d /usr/local/bin ]; then
            # NixOS has no FHS /usr/local/bin by default; use the per-user prefix.
            if [ -n "${HOME:-}" ]; then
                PREFIX="$HOME/.local/bin"
            else
                die "HOME is unset - please pass --prefix <dir>."
            fi
        elif [ "$IS_ROOT" = 1 ] || [ -w /usr/local/bin ] || [ "$WANT_SERVICE" = 1 ]; then
            PREFIX=/usr/local/bin
        elif [ -n "${HOME:-}" ]; then
            PREFIX="$HOME/.local/bin"
        else
            die "HOME is unset - please pass --prefix <dir>."
        fi
    fi
}

dir_sudo() {  # $1 = target dir -> echoes $SUDO if elevation is needed to write there
    _d=$1
    if [ "$IS_ROOT" = 1 ]; then return 0; fi
    _anc=$_d
    while [ ! -d "$_anc" ]; do
        _next=$(dirname "$_anc")
        [ "$_next" = "$_anc" ] && break
        _anc=$_next
    done
    if [ ! -w "$_anc" ] && [ -n "$SUDO" ]; then
        printf '%s' "$SUDO"
    fi
}

# --------------------------------------------------------------- uninstall
do_uninstall() {
    resolve_prefix
    log "DSD uninstaller"
    log "  binary: $PREFIX/dsd"
    if [ -z "$STATE_DIR" ]; then
        if [ "$IS_ROOT" = 1 ] || [ -n "$SUDO" ]; then
            STATE_DIR=/var/lib/dsd
        else
            STATE_DIR="${HOME:-~}/.local/share/dsd"
        fi
    fi
    if [ "$DRY_RUN" = 0 ]; then
        if ! ask_yn "Remove DSD binary and systemd service? (data in $STATE_DIR is kept)" n; then
            log "Aborted - nothing removed."
            exit 0
        fi
    fi
    if [ "$IS_NIXOS" = 1 ]; then
        # The unit is declarative (generated from the NixOS configuration);
        # /etc/systemd/system is read-only, so there is nothing to remove
        # there. Removing the snippet from the configuration + a rebuild
        # is what uninstalls the service.
        log "NixOS detected: dsd.service is declared in your NixOS configuration, so no unit"
        log "file is removed here. To stop and remove the service: delete systemd.services.dsd"
        log "from your configuration (see $STATE_DIR/dsd-nixos.nix if generated) and run:"
        log "  sudo nixos-rebuild switch"
    elif [ -e /etc/systemd/system/dsd.service ] || [ "$DRY_RUN" = 1 ]; then
        if have systemctl; then
            # shellcheck disable=SC2086
            run $SUDO systemctl disable --now dsd.service || true
        fi
        # shellcheck disable=SC2086
        run $SUDO rm -f /etc/systemd/system/dsd.service
        if have systemctl; then
            # shellcheck disable=SC2086
            run $SUDO systemctl daemon-reload || true
        fi
    fi
    _bs=$(dir_sudo "$PREFIX")
    # shellcheck disable=SC2086
    run $_bs rm -f "$PREFIX/dsd"
    log ""
    log "DSD removed. Your data was kept at: $STATE_DIR"
    log "To delete it as well:  rm -rf $STATE_DIR"
}

if [ "$UNINSTALL" = 1 ]; then
    do_uninstall
    exit 0
fi

# Fail fast if --service was requested explicitly without privileges.
if [ "$SERVICE_MODE" = yes ] && [ "$IS_ROOT" = 0 ] && [ -z "$SUDO" ]; then
    die "--service requires root or sudo. Run as root, install sudo, or pass --no-service."
fi

# -------------------------------------------------------------- work dirs
if have mktemp; then
    WORK=$(mktemp -d 2>/dev/null) || WORK=""
else
    WORK=""
fi
[ -n "$WORK" ] || WORK="/tmp/dsd-install.$$"
mkdir -p "$WORK" || die "cannot create temporary directory $WORK"
trap 'rm -rf "$WORK"' EXIT INT TERM

# ===================================================================== main
print_logo() {
    # Pure ASCII source emitting UTF-8 block glyphs matching assets/logo.png
    if [ "$USE_PIXEL" = 1 ]; then
        if [ "$USE_COLOR" = 1 ]; then
            _C1=$_BLK; _C2=$_BLK; _C3=$_BLK
        else
            _C1=$_BLK; _C2=$_SHD; _C3=$_MED
        fi
        printf '\n'
        px_box_top 60
        printf "${_RULE}${_PX_V}${_R}                                                            ${_RULE}${_PX_V}${_R}\n"
        printf "${_RULE}${_PX_V}${_R}  ${_LT}      ${_C1}${_C1}                  ${_C1}${_C1}${_R}                              ${_RULE}${_PX_V}${_R}\n"
        printf "${_RULE}${_PX_V}${_R}  ${_LT}${_C1}${_C1}${_C1}${_C1}${_C1}${_C1}${_C1}${_C1}  ${_C1}${_C1}${_C1}${_C1}${_C1}${_C1}${_C1}${_C1}  ${_C1}${_C1}${_C1}${_C1}${_C1}${_C1}${_C1}${_C1}${_R}                              ${_RULE}${_PX_V}${_R}\n"
        printf "${_RULE}${_PX_V}${_R}  ${_LT}${_C1}${_C1}    ${_C1}${_C1}  ${_C1}${_C1}${_LD}${_C3}${_C3}${_C3}${_C3}${_LT}    ${_C1}${_C1}    ${_C1}${_C1}${_R}    ${_W}Dank Server Dashboard${_R}     ${_RULE}${_PX_V}${_R}\n"
        printf "${_RULE}${_PX_V}${_R}  ${_LG}${_C2}${_C2}${_LD}${_C3}${_C3}${_C3}${_C3}${_LG}${_C2}${_C2}  ${_C2}${_C2}${_LT}${_C1}${_C1}${_C1}${_C1}${_C1}${_C1}  ${_LG}${_C2}${_C2}${_LD}${_C3}${_C3}${_C3}${_C3}${_LG}${_C2}${_C2}${_R}    ${_DIM}static musl installer${_R}     ${_RULE}${_PX_V}${_R}\n"
        printf "${_RULE}${_PX_V}${_R}  ${_LG}${_C2}${_C2}${_LD}${_C3}${_C3}${_C3}${_C3}${_LG}${_C2}${_C2}    ${_LD}${_C3}${_C3}${_C3}${_C3}${_LG}${_C2}${_C2}  ${_C2}${_C2}${_LD}${_C3}${_C3}${_C3}${_C3}${_LG}${_C2}${_C2}${_R}                              ${_RULE}${_PX_V}${_R}\n"
        printf "${_RULE}${_PX_V}${_R}  ${_LG}${_C2}${_C2}${_C2}${_C2}${_C2}${_C2}${_C2}${_C2}  ${_C2}${_C2}${_C2}${_C2}${_C2}${_C2}${_C2}${_C2}  ${_C2}${_C2}${_C2}${_C2}${_C2}${_C2}${_C2}${_C2}${_R}                              ${_RULE}${_PX_V}${_R}\n"
        printf "${_RULE}${_PX_V}${_R}                                                            ${_RULE}${_PX_V}${_R}\n"
        px_box_mid 60
        printf "${_RULE}${_PX_V}${_R}  ${_BLUE}${_SQ}${_R} ${_DIM}repo${_R} ${_W}%-18s${_R}  ${_BLUE}${_SQ}${_R} ${_DIM}arch${_R} %-10s  ${_BLUE}${_SQ}${_R} ${_DIM}port${_R} %-5s  ${_RULE}${_PX_V}${_R}\n" "$REPO" "$ASSET_ARCH" "$PORT"
        if [ "$DRY_RUN" = 1 ]; then
            printf "${_RULE}${_PX_V}${_R}  ${_AMBER}${_SQ}${_R} ${_AMBER}mode${_R} ${_DIM}DRY RUN (no changes will be written)${_R}               ${_RULE}${_PX_V}${_R}\n"
        fi
        px_box_bot 60
    else
        printf '\n'
        printf "        ${_BLK}${_BLK}                  ${_BLK}${_BLK}\n"
        printf "  ${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}  ${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}  ${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}\n"
        printf "  ${_BLK}${_BLK}    ${_BLK}${_BLK}  ${_BLK}${_BLK}${_MED}${_MED}${_MED}${_MED}    ${_BLK}${_BLK}    ${_BLK}${_BLK}\n"
        printf "  ${_SHD}${_SHD}${_MED}${_MED}${_MED}${_MED}${_SHD}${_SHD}  ${_SHD}${_SHD}${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}${_BLK}  ${_SHD}${_SHD}${_MED}${_MED}${_MED}${_MED}${_SHD}${_SHD}\n"
        printf "  ${_SHD}${_SHD}${_MED}${_MED}${_MED}${_MED}${_SHD}${_SHD}    ${_MED}${_MED}${_MED}${_MED}${_SHD}${_SHD}  ${_SHD}${_SHD}${_MED}${_MED}${_MED}${_MED}${_SHD}${_SHD}\n"
        printf "  ${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}  ${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}  ${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}${_SHD}\n"
        printf '\n'
        log "DSD installer - single static binary, no compilation"
        log "  repo: $REPO   arch: $ARCH_RAW -> $ASSET_ARCH   port: $PORT"
        [ "$DRY_RUN" = 1 ] && log "  mode: DRY RUN (nothing will be changed)"
    fi
}

print_logo

step "Checking dependencies"
ensure_deps

step "Checking container engines (Docker / Podman)"
ensure_container_engines

step "Resolving release"
META=""
DL_URL=""
DL_ACCEPT=""
SUM_URL=""
SUM_ACCEPT=""
if [ "$DRY_RUN" = 1 ]; then
    [ -n "$TAG" ] || TAG=v0.0.0-dryrun
    case $TAG in v*) ;; *) TAG="v$TAG" ;; esac
    ASSET="dsd-$TAG-linux-$ASSET_ARCH.tar.gz"
    DL_URL="https://github.com/$REPO/releases/download/$TAG/$ASSET"
    SUM_URL="$DL_URL.sha256"
    log "  [dry-run] would query https://api.github.com/repos/$REPO/releases/latest"
    log "  [dry-run] asset: $ASSET"
    log "  [dry-run] url:   $DL_URL"
else
    case $TAG in
        "") ;;
        v*) ;;
        *) TAG="v$TAG" ;;
    esac
    if [ -z "$TAG" ]; then
        log "  querying latest release from github.com ..."
        META=$(fetch_stdout "https://api.github.com/repos/$REPO/releases/latest") \
            || die "could not query the latest release. Check your network. If $REPO is private, set DSD_GITHUB_TOKEN and re-run, or pin a version with --version."
        TAG=$(printf '%s' "$META" | json_tag_name)
        [ -n "$TAG" ] || die "could not determine the latest release tag from the GitHub API response."
    elif [ -n "$TOKEN" ]; then
        # Private repos require the API asset endpoint (browser URL returns 404).
        log "  querying release $TAG metadata from github.com ..."
        META=$(fetch_stdout "https://api.github.com/repos/$REPO/releases/tags/$TAG") \
            || die "could not query release $TAG. Check that it exists and that DSD_GITHUB_TOKEN has repo read access."
    fi
    ASSET="dsd-$TAG-linux-$ASSET_ARCH.tar.gz"
    SUM_ASSET="$ASSET.sha256"
    if [ -n "$META" ]; then
        if [ -n "$TOKEN" ]; then
            DL_URL=$(printf '%s' "$META" | json_asset_field "$ASSET" url)
            [ -n "$DL_URL" ] && DL_ACCEPT="application/octet-stream"
            SUM_URL=$(printf '%s' "$META" | json_asset_field "$SUM_ASSET" url)
            [ -n "$SUM_URL" ] && SUM_ACCEPT="application/octet-stream"
        fi
        if [ -z "$DL_URL" ]; then
            DL_URL=$(printf '%s' "$META" | json_asset_field "$ASSET" browser_download_url)
        fi
        if [ -z "$SUM_URL" ]; then
            SUM_URL=$(printf '%s' "$META" | json_asset_field "$SUM_ASSET" browser_download_url)
        fi
    fi
    [ -n "$DL_URL" ] || DL_URL="https://github.com/$REPO/releases/download/$TAG/$ASSET"
    if [ -z "$SUM_URL" ] && [ -z "$META" ]; then
        SUM_URL="$DL_URL.sha256"
    fi
    log "  release: $TAG"
    log "  asset:   $ASSET"
fi

step "Downloading $ASSET"
PKG="$WORK/$ASSET"
SUM_FILE="$PKG.sha256"
if [ "$DRY_RUN" = 1 ]; then
    run curl -fL --progress-bar -o "$PKG" "$DL_URL"
else
    fetch_file "$DL_URL" "$PKG" "$DL_ACCEPT" \
        || die "download failed: $DL_URL (does release $TAG exist for $ASSET_ARCH? If the repo is private, set DSD_GITHUB_TOKEN.)"
    log "  downloaded $(wc -c < "$PKG" | tr -d ' ') bytes"
fi

step "Verifying SHA-256 checksum"
if [ "$DRY_RUN" = 1 ]; then
    run curl -fL --progress-bar -o "$SUM_FILE" "$SUM_URL"
    log "  [dry-run] would compare sha256sum of the tarball against the .sha256 file"
elif [ -z "$SUM_URL" ]; then
    warn "no .sha256 checksum asset published for $TAG - continuing without verification."
else
    if fetch_file "$SUM_URL" "$SUM_FILE" "$SUM_ACCEPT"; then
        [ -s "$SUM_FILE" ] || die "downloaded checksum file is empty: $SUM_URL"
        EXPECTED=$(tr -d '\r' < "$SUM_FILE" | awk '{print $1; exit}' | tr 'A-F' 'a-f')
        case $EXPECTED in
            *[!0-9a-f]*|'') die "invalid SHA-256 checksum format in $SUM_ASSET: '$EXPECTED'" ;;
        esac
        [ "${#EXPECTED}" = "64" ] || die "invalid SHA-256 checksum length in $SUM_ASSET: '$EXPECTED'"
        if have sha256sum; then
            ACTUAL=$(sha256sum "$PKG" | awk '{print $1; exit}' | tr 'A-F' 'a-f')
        else
            ACTUAL=$(shasum -a 256 "$PKG" | awk '{print $1; exit}' | tr 'A-F' 'a-f')
        fi
        if [ "$ACTUAL" = "$EXPECTED" ]; then
            log "  checksum OK ($ACTUAL)"
        else
            die "checksum mismatch! expected $EXPECTED but got $ACTUAL - refusing to install."
        fi
    elif [ -n "$META" ]; then
        die "failed to download published checksum file: $SUM_URL"
    else
        warn "no .sha256 checksum published for this release - continuing without verification."
    fi
fi

step "Extracting package"
SRC_BIN=""
if [ "$DRY_RUN" = 1 ]; then
    run mkdir -p "$WORK/x"
    run tar -xzf "$PKG" -C "$WORK/x"
    SRC_BIN="$WORK/x/dsd"
    log "  [dry-run] would extract the 'dsd' binary from the tarball"
else
    mkdir -p "$WORK/x" || die "cannot create $WORK/x"
    tar -xzf "$PKG" -C "$WORK/x" || die "failed to extract $ASSET (corrupt download?)"
    if [ -f "$WORK/x/dsd" ]; then
        SRC_BIN="$WORK/x/dsd"
    elif have find; then
        SRC_BIN=$(find "$WORK/x" -name dsd -type f | head -n 1)
    fi
    [ -n "$SRC_BIN" ] || die "no 'dsd' binary found inside $ASSET."
    log "  found binary: $SRC_BIN"
fi

step "Installing binary"
resolve_prefix
if [ "$DRY_RUN" = 1 ]; then
    _s=$(dir_sudo "$PREFIX")
    # shellcheck disable=SC2086
    run $_s mkdir -p "$PREFIX"
    # shellcheck disable=SC2086
    run $_s install -m 0755 "$SRC_BIN" "$PREFIX/dsd"
else
    if ! mkdir -p "$PREFIX" 2>/dev/null; then
        if [ -n "$SUDO" ]; then
            # shellcheck disable=SC2086
            run $SUDO mkdir -p "$PREFIX" || die "cannot create $PREFIX even with sudo."
            NEED_SUDO=1
        else
            die "cannot create $PREFIX - try --prefix with a writable directory (e.g. ~/.local/bin)."
        fi
    fi
    if [ ! -w "$PREFIX" ] && [ -n "$SUDO" ]; then NEED_SUDO=1; fi
    _s=""
    [ "$NEED_SUDO" = 1 ] && _s=$SUDO
    if have install; then
        # install unlinks the destination first, so upgrading a running binary works cleanly.
        # shellcheck disable=SC2086
        run $_s install -m 0755 "$SRC_BIN" "$PREFIX/dsd" || die "installing the binary failed."
    else
        # Atomic copy+rename avoids ETXTBSY when upgrading a running binary.
        _tmp_bin="$PREFIX/.dsd.new.$$"
        # shellcheck disable=SC2086
        run $_s cp "$SRC_BIN" "$_tmp_bin" || die "copying the binary failed."
        # shellcheck disable=SC2086
        run $_s chmod 0755 "$_tmp_bin" || die "chmod failed."
        # shellcheck disable=SC2086
        run $_s mv -f "$_tmp_bin" "$PREFIX/dsd" || die "moving binary into place failed."
    fi
    log "  installed: $PREFIX/dsd"
    case ":${PATH:-}:" in
        *":$PREFIX:"*) ;;
        *) warn "$PREFIX is not in your PATH - run it as $PREFIX/dsd or add $PREFIX to PATH." ;;
    esac
fi

if [ -z "$STATE_DIR" ]; then
    if [ "$WANT_SERVICE" = 1 ]; then
        STATE_DIR=/var/lib/dsd
    elif [ -n "${HOME:-}" ]; then
        STATE_DIR="$HOME/.local/share/dsd"
    else
        STATE_DIR=/var/lib/dsd
    fi
fi

step "Preparing data directory $STATE_DIR"
_ss=$(dir_sudo "$STATE_DIR")
if [ "$DRY_RUN" = 1 ]; then
    # shellcheck disable=SC2086
    run $_ss mkdir -p "$STATE_DIR/stacks"
else
    if [ "$WANT_SERVICE" = 1 ] && [ "$IS_ROOT" = 0 ]; then
        # shellcheck disable=SC2086
        run $SUDO mkdir -p "$STATE_DIR/stacks" || die "cannot create $STATE_DIR (sudo)."
    else
        # shellcheck disable=SC2086
        run $_ss mkdir -p "$STATE_DIR/stacks" || die "cannot create $STATE_DIR - pass --state-dir with a writable path."
    fi
    log "  data dir ready (database: $STATE_DIR/dsd.db)"
fi

step "Systemd service / run mode"
UNIT_TEXT=$(cat <<EOF
[Unit]
Description=DSD - Dank Server Dashboard
After=network-online.target
Wants=network-online.target
# Keep retrying every RestartSec if bind() fails while the network/interface
# is still coming up after a reboot (default start-limit would give up for good).
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart="$PREFIX/dsd" --host $BIND_HOST --port $PORT --db "$STATE_DIR/dsd.db" --stacks-dir "$STATE_DIR/stacks"
WorkingDirectory=$STATE_DIR
Restart=on-failure
RestartSec=3
User=root
Environment="RUST_LOG=info"
NoNewPrivileges=false

[Install]
WantedBy=multi-user.target
EOF
)

INSTALLED_SERVICE=0
NIXOS_PENDING=0
if [ "$WANT_SERVICE" = 1 ] && [ "$IS_NIXOS" = 1 ]; then
    # NixOS: /etc/systemd/system is read-only (generated from the NixOS
    # configuration into the Nix store), and systemctl enable would write
    # there too. So instead of installing a unit file, emit a declarative
    # systemd.services.dsd snippet for the user's configuration. A
    # `systemctl restart` of an already-declared unit is fine (no writes).
    SNIPPET_FILE="$STATE_DIR/dsd-nixos.nix"
    cat > "$WORK/dsd-nixos.nix" <<EOF
# DSD - NixOS service, generated by the DSD installer.
# Paste into /etc/nixos/configuration.nix (or import from your own module),
# then run: sudo nixos-rebuild switch
systemd.services.dsd = {
  description = "DSD - Dank Server Dashboard";
  after = [ "network-online.target" ];
  wants = [ "network-online.target" ];
  wantedBy = [ "multi-user.target" ];
  startLimitIntervalSec = 0;
  serviceConfig = {
    Type = "simple";
    ExecStart = "$PREFIX/dsd --host $BIND_HOST --port $PORT --db $STATE_DIR/dsd.db --stacks-dir $STATE_DIR/stacks";
    WorkingDirectory = "$STATE_DIR";
    Restart = "on-failure";
    RestartSec = 3;
    User = "root";
    Environment = "RUST_LOG=info";
  };
};
EOF
    if [ "$DRY_RUN" = 1 ]; then
        log "  [dry-run] NixOS detected: would write the declarative service snippet to $SNIPPET_FILE:"
        sed 's/^/    /' "$WORK/dsd-nixos.nix"
        log "  [dry-run] then add it to your NixOS configuration and run: sudo nixos-rebuild switch"
        NIXOS_PENDING=1
    else
        _changed=1
        _had_snippet=0
        if [ -f "$SNIPPET_FILE" ]; then
            _had_snippet=1
            if [ "$(cat "$SNIPPET_FILE" 2>/dev/null)" = "$(cat "$WORK/dsd-nixos.nix")" ]; then
                _changed=0
            fi
        fi
        _ss=$(dir_sudo "$STATE_DIR")
        # shellcheck disable=SC2086
        run $_ss install -m 0644 "$WORK/dsd-nixos.nix" "$SNIPPET_FILE" \
            || die "could not write $SNIPPET_FILE."
        if have systemctl && systemctl is-active --quiet dsd.service >/dev/null 2>&1; then
            # Unit already declared in the NixOS configuration and running:
            # an update only needs a restart to pick up the new binary,
            # unless the snippet itself changed (port/host/prefix/state).
            INSTALLED_SERVICE=1
            if [ "$_changed" = 1 ] && [ "$_had_snippet" = 1 ]; then
                warn "service snippet changed - update your NixOS configuration with $SNIPPET_FILE and run: sudo nixos-rebuild switch (restarting with the current configuration now)."
            fi
            # shellcheck disable=SC2086
            if run $SUDO systemctl restart dsd.service; then
                log "  NixOS service dsd is already declared and active - restarted to pick up the new binary."
            else
                warn "NixOS service dsd restart failed - check: systemctl status dsd"
            fi
        else
            NIXOS_PENDING=1
            log "  NixOS detected: /etc is read-only, so dsd.service cannot be installed imperatively."
            log "  Wrote the declarative snippet to $SNIPPET_FILE:"
            sed 's/^/    /' "$WORK/dsd-nixos.nix"
            log "  Add it to your NixOS configuration (configuration.nix or a module), then run:"
            log "    sudo nixos-rebuild switch"
            log "  Until then, start DSD manually with the printed command below."
        fi
    fi
elif [ "$WANT_SERVICE" = 1 ]; then
    if [ "$DRY_RUN" = 1 ]; then
        log "  [dry-run] would write /etc/systemd/system/dsd.service:"
        printf '%s\n' "$UNIT_TEXT" | sed 's/^/    /'
        # shellcheck disable=SC2086
        run $SUDO systemctl daemon-reload
        # shellcheck disable=SC2086
        run $SUDO systemctl enable dsd.service
        # shellcheck disable=SC2086
        run $SUDO systemctl restart dsd.service
        INSTALLED_SERVICE=1
    elif ask_yn "Install and start the systemd service (dsd.service)?" y; then
        printf '%s\n' "$UNIT_TEXT" > "$WORK/dsd.service"
        # shellcheck disable=SC2086
        run $SUDO install -m 0644 "$WORK/dsd.service" /etc/systemd/system/dsd.service \
            || die "writing /etc/systemd/system/dsd.service failed."
        # shellcheck disable=SC2086
        run $SUDO systemctl daemon-reload || die "systemctl daemon-reload failed."
        # shellcheck disable=SC2086
        run $SUDO systemctl enable dsd.service || warn "systemctl enable dsd.service failed."
        # Use restart so upgrades pick up the newly installed binary immediately.
        # shellcheck disable=SC2086
        if run $SUDO systemctl restart dsd.service; then
            INSTALLED_SERVICE=1
            log "  service installed and started."
        else
            warn "service unit installed but failed to start - check: systemctl status dsd"
            INSTALLED_SERVICE=1
        fi
    else
        log "  skipping service installation (manual mode)."
    fi
fi

if [ "$INSTALLED_SERVICE" = 0 ]; then
    RUN_CMD="\"$PREFIX/dsd\" --host $BIND_HOST --port $PORT --db \"$STATE_DIR/dsd.db\" --stacks-dir \"$STATE_DIR/stacks\""
    if [ "$DRY_RUN" = 1 ]; then
        log "  [dry-run] manual run command would be:"
    else
        log "  run DSD manually with:"
    fi
    log "    $RUN_CMD"
fi

step "Smoke test"
if [ "$DRY_RUN" = 1 ]; then
    run "$PREFIX/dsd" --version
    log "  [dry-run] would run the installed binary with --version"
else
    if VER_OUT=$("$PREFIX/dsd" --version 2>&1); then
        case $VER_OUT in
            dsd\ *) log "  smoke test ok: $VER_OUT" ;;
            *)      die "unexpected --version output from $PREFIX/dsd: $VER_OUT" ;;
        esac
    else
        _rc=$?
        die "the installed binary failed its smoke test ($PREFIX/dsd --version exited $_rc): $VER_OUT"
    fi
fi

step "Done"
TS_IP=$(detect_tailscale_ip || true)
LAN_IP=$(detect_lan_ip || true)
if [ -n "$TS_IP" ]; then
    QR_URL="http://$TS_IP:$PORT"
elif [ -n "$LAN_IP" ]; then
    QR_URL="http://$LAN_IP:$PORT"
else
    QR_URL="http://localhost:$PORT"
fi
if [ "$USE_PIXEL" = 1 ]; then
    printf '\n'
    px_box_top 60
    printf "${_RULE}${_PX_V}${_R}  ${_GREEN}${_SQ}${_R} ${_W}DSD is installed${_R}                                        ${_RULE}${_PX_V}${_R}\n"
    px_box_mid 60
    if [ "$INSTALLED_SERVICE" = 1 ]; then
        printf "${_RULE}${_PX_V}${_R}  ${_DIM}Service${_R}    ${_W}%-46s${_R} ${_RULE}${_PX_V}${_R}\n" "dsd.service  (systemctl status dsd)"
    fi
    if [ "$NIXOS_PENDING" = 1 ]; then
        printf "${_RULE}${_PX_V}${_R}  ${_DIM}Service${_R}    ${_W}%-46s${_R} ${_RULE}${_PX_V}${_R}\n" "dsd.service (pending NixOS rebuild)"
    fi
    printf "${_RULE}${_PX_V}${_R}  ${_DIM}Binary${_R}     ${_SUB}%-46s${_R} ${_RULE}${_PX_V}${_R}\n" "$PREFIX/dsd"
    printf "${_RULE}${_PX_V}${_R}  ${_DIM}Data${_R}       ${_SUB}%-46s${_R} ${_RULE}${_PX_V}${_R}\n" "$STATE_DIR"
    px_box_mid 60
    printf "${_RULE}${_PX_V}${_R}  ${_BLUE}${_SQ}${_R} ${_DIM}Local${_R}      ${_BLUE_HI}%-44s${_R} ${_RULE}${_PX_V}${_R}\n" "http://localhost:$PORT"
    if [ -n "$TS_IP" ]; then
        printf "${_RULE}${_PX_V}${_R}  ${_GREEN}${_SQ}${_R} ${_DIM}Tailscale${_R}  ${_BLUE_HI}%-44s${_R} ${_RULE}${_PX_V}${_R}\n" "http://$TS_IP:$PORT"
    else
        printf "${_RULE}${_PX_V}${_R}  ${_DIM}${_SQE}${_R} ${_DIM}Tailscale${_R}  ${_DIM}%-44s${_R} ${_RULE}${_PX_V}${_R}\n" "not detected (use host IP with port $PORT)"
    fi
    px_box_bot 60
    print_qr "$QR_URL"
    printf '\n'
    printf "  ${_DIM}First run:${_R} ${_SUB}create the admin account in the setup wizard.${_R}\n"
    printf "  ${_DIM}Manage:${_R}    ${_SUB}systemctl {status|restart|stop} dsd${_R}\n"
    printf "  ${_DIM}Uninstall:${_R} ${_SUB}curl -fsSL https://dsd.pskv.cc/install.sh | sh -s -- --uninstall${_R}\n"
    if [ "$DRY_RUN" = 1 ]; then
        printf '\n'
        printf "  ${_AMBER}${_SQ}${_R} ${_AMBER}DRY RUN complete${_R} ${_DIM}- nothing was changed.${_R}\n"
    fi
else
    log ""
    log "DSD is installed."
    if [ "$INSTALLED_SERVICE" = 1 ]; then
        log "  Service:  dsd.service  (systemctl status dsd)"
        log "  Binary:   $PREFIX/dsd"
    else
        log "  Binary:   $PREFIX/dsd"
        if [ "$NIXOS_PENDING" = 1 ]; then
            log "  Service:  dsd.service - ACTION REQUIRED (NixOS): add $STATE_DIR/dsd-nixos.nix to"
            log "            your NixOS configuration and run: sudo nixos-rebuild switch"
        fi
    fi
    log "  Data:     $STATE_DIR (dsd.db + stacks/)"
    log "  Open:     http://localhost:$PORT"
    if [ -n "$TS_IP" ]; then
        log "  Tailscale: http://$TS_IP:$PORT"
    else
        log "            (on your LAN / over Tailscale, use this machine's IP/hostname with port $PORT)"
    fi
    print_qr "$QR_URL"
    log "  First run: create the admin account in the browser setup wizard."
    log ""
    log "  Manage:   systemctl {status|restart|stop} dsd   (service installs)"
    log "  Uninstall: curl -fsSL https://dsd.pskv.cc/install.sh | sh -s -- --uninstall"
    if [ "$DRY_RUN" = 1 ]; then
        log ""
        log "DRY RUN complete - nothing was changed."
    fi
fi
