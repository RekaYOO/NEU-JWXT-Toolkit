set -eu
mkdir -p /opt/neu-toolbox
tar xzf /mnt/bundle/bundle.tgz --strip-components=1 -C /opt/neu-toolbox
useradd --system --user-group --no-create-home neu-toolbox
cp /opt/neu-toolbox/neu-toolbox.service /etc/systemd/system/
umask 077
echo NEU_JWXT_PUBLIC_ORIGIN=https://toolbox.example.invalid >/etc/neu-toolbox.env
echo NEU_JWXT_ACCESS_PASSWORD=$(cat /proc/sys/kernel/random/uuid) >>/etc/neu-toolbox.env
echo NEU_JWXT_ADMIN_ACCOUNT=20990001 >>/etc/neu-toolbox.env
cp /etc/neu-toolbox.env /root/test-login.env
cat /proc/sys/kernel/random/boot_id >/root/previous-boot
cp /mnt/bundle/reboot.sh /root/reboot-check.sh
systemctl daemon-reload
systemctl enable --now neu-toolbox
curl --retry 30 --retry-connrefused --retry-delay 1 -fsS 127.0.0.1:8000/api/health >/tmp/health
grep -q '"backend":"go"' /tmp/health
test "$(stat -c '%a %U' /var/lib/neu-toolbox)" = '700 neu-toolbox'
sed -i '/_PASSWORD=/d' /etc/neu-toolbox.env
systemctl restart neu-toolbox
curl --retry 15 --retry-connrefused --retry-delay 1 -fsS 127.0.0.1:8000/api/health >/dev/null
test "$(curl -so /dev/null -w %{http_code} 127.0.0.1:8000/api/status)" = 401
systemctl is-active --quiet neu-toolbox
if test -f /mnt/bundle/selection.test; then
    install -m 0700 /mnt/bundle/selection.test /root/selection.test
    install -m 0555 /mnt/bundle/selection.test /usr/local/bin/toolbox-session.test
    TOOLBOX_TEST_REBOOT_PHASE=prepare TOOLBOX_TEST_REBOOT_DIR=/root/selection-fixture /root/selection.test -test.run=^TestSelectionTaskUnknownSubmissionSurvivesRestartAndRoundEnd$ -test.v
fi
echo TOOLBOX_SYSTEMD_OK
