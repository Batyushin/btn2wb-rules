#!/bin/bash
set -e

PKG_NAME="btn2wb-rules"
PKG_VER="2.0.9"
BUILD_DIR="build_deb"

echo "1. Установка зависимостей Node.js..."
cd src
npm install --production
cd ..

echo "2. Подготовка структуры .deb пакета..."
rm -rf "${BUILD_DIR}"
mkdir -p "${BUILD_DIR}/DEBIAN"
mkdir -p "${BUILD_DIR}/usr/lib/${PKG_NAME}"
mkdir -p "${BUILD_DIR}/etc"
mkdir -p "${BUILD_DIR}/usr/share/wb-mqtt-confed/schemas"
mkdir -p "${BUILD_DIR}/usr/share/wb-mqtt-homeui/gates.d"
mkdir -p "${BUILD_DIR}/usr/lib/systemd/system"

cp -r src/* "${BUILD_DIR}/usr/lib/${PKG_NAME}/"
cp config/btn2wb-rules.conf "${BUILD_DIR}/etc/btn2wb-rules.conf"
cp config/btn2wb-rules.schema.json "${BUILD_DIR}/usr/share/wb-mqtt-confed/schemas/btn2wb-rules.schema.json"
cp config/btn2wb-rules.gate.json "${BUILD_DIR}/usr/share/wb-mqtt-homeui/gates.d/btn2wb-rules.json"
cp systemd/btn2wb-rules.service "${BUILD_DIR}/usr/lib/systemd/system/btn2wb-rules.service"

cat <<EOF > "${BUILD_DIR}/DEBIAN/control"
Package: ${PKG_NAME}
Version: ${PKG_VER}
Section: misc
Priority: optional
Architecture: all
Depends: nodejs, mosquitto, wb-rules, wb-mqtt-homeui (>= 2.241.0)
Maintainer: Dmitry Batyushin (@red_ik) <batyushin@batyushin.ru>
Description: Visual constructor of native wb-rules scripts for Wiren Board
 Generates standalone /etc/wb-rules/*.js files for relays, wb-led/DALI dimmers,
 global/local master switches, and WD-14 virtual press counters.
EOF

cat <<EOF > "${BUILD_DIR}/DEBIAN/conffiles"
/etc/btn2wb-rules.conf
EOF

cat <<'EOF' > "${BUILD_DIR}/DEBIAN/postinst"
#!/bin/sh
set -e
systemctl daemon-reload
systemctl enable btn2wb-rules.service
systemctl restart btn2wb-rules.service
systemctl restart wb-mqtt-confed.service || true
systemctl restart wb-mqtt-homeui.service || true
systemctl reload nginx.service || true
exit 0
EOF
chmod 755 "${BUILD_DIR}/DEBIAN/postinst"

cat <<'EOF' > "${BUILD_DIR}/DEBIAN/prerm"
#!/bin/sh
set -e
if [ "$1" = "remove" ] || [ "$1" = "purge" ]; then
  systemctl stop btn2wb-rules.service || true
  systemctl disable btn2wb-rules.service || true
fi
exit 0
EOF
chmod 755 "${BUILD_DIR}/DEBIAN/prerm"

cat <<'EOF' > "${BUILD_DIR}/DEBIAN/postrm"
#!/bin/sh
set -e
systemctl daemon-reload
systemctl restart wb-mqtt-confed.service || true
systemctl restart wb-mqtt-homeui.service || true
systemctl reload nginx.service || true
if [ "$1" = "purge" ]; then
  rm -f /etc/btn2wb-rules.conf
fi
exit 0
EOF
chmod 755 "${BUILD_DIR}/DEBIAN/postrm"

chown -R root:root "${BUILD_DIR}" 2>/dev/null || true
dpkg-deb --root-owner-group --build "${BUILD_DIR}" "${PKG_NAME}_${PKG_VER}_all.deb"
rm -rf "${BUILD_DIR}"
echo "Готово! Собран пакет: ${PKG_NAME}_${PKG_VER}_all.deb"
