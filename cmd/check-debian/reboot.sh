set -eu
test "$(cat /root/previous-boot)" != "$(cat /proc/sys/kernel/random/boot_id)"
if grep -q _PASSWORD /etc/neu-toolbox.env; then exit 1; fi
systemctl is-enabled --quiet neu-toolbox
base=http://localhost:8000/api
if ! curl -4fsS --retry 30 --retry-connrefused --retry-delay 1 "$base/health" >/dev/null 2>&1; then
    systemctl list-jobs --no-pager
    systemctl show neu-toolbox -p ActiveState -p SubState -p Result -p ExecMainStatus
    journalctl -b -u neu-toolbox --no-pager -n 10
    echo TOOLBOX_DIAG_END
    curl -4fsS --retry 150 --retry-connrefused --retry-delay 1 "$base/health" >/dev/null 2>&1
fi
systemctl is-active --quiet neu-toolbox
. /root/test-login.env
umask 077
jar=$(mktemp)
trap 'rm -f "$jar"' EXIT
login() {
    printf '{"password":"%s"}' "$2" | curl -4fsS -b "$jar" -c "$jar" -H 'Content-Type: application/json' -d @- "$base/$1/login" | grep -q '"success":true'
}
login access "$NEU_JWXT_ACCESS_PASSWORD"
test "$(curl -4s -b "$jar" -o /dev/null -w '%{http_code}' "$base/admin/accounts")" = 401
test "$(curl -4s -o /dev/null -w '%{http_code}' http://localhost:8000/admin)" = 404
if test -x /usr/local/bin/toolbox-session.test; then
session_output=$(runuser -u neu-toolbox -- env NEU_TOOLBOX_QA_MAINTENANCE=1 /usr/local/bin/toolbox-session.test -test.run '^TestLinuxMaintenanceFixtureSession$')
printf '%s\n' "$session_output" | awk -F '\t' '$6 == "neu_toolbox_session" { print; found = 1 } END { if (!found) exit 1 }' >> "$jar"
curl -4fsS -b "$jar" "$base/admin/accounts" | grep -q '"default_administrator":"20990001"'
TOOLBOX_TEST_REBOOT_PHASE=recover TOOLBOX_TEST_REBOOT_DIR=/root/selection-fixture /root/selection.test -test.run=^TestSelectionTaskUnknownSubmissionSurvivesRestartAndRoundEnd$ -test.v
fi
echo TOOLBOX_REBOOT_OK
