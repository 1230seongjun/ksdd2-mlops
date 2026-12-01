# infra/onprem — 온프레미스 VM 구성 (0.8)

클러스터 밖에 두는 서비스(데이터 저장소, DB, 이미지 레지스트리, 코드 저장소)를 VM별로 나눈 구성입니다. 각 서비스는 패키지로 설치하지 않고 컨테이너로 띄우고, Quadlet으로 systemd에 등록해 재부팅해도 다시 뜨게 합니다. 업데이트는 파일의 이미지 태그를 바꾸고 서비스를 다시 시작하면 됩니다.

클러스터 밖에 두는 이유는 클러스터를 지우고 다시 만들어도 이 데이터는 남아야 하기 때문입니다. 클러스터가 이미지를 받아 가는 레지스트리가 클러스터 안에 있으면, 클러스터가 고장 났을 때 다시 세울 이미지도 받을 수 없습니다.

## VM

| VM | 내부 IP | 서비스 | 포트 |
|---|---|---|---|
| server-307-06 (저장소 VM) | 10.250.253.246 | SeaweedFS, PostgreSQL, zot | 8333 (S3), 5432 (DB), 5000 (레지스트리) |
| server-307-08 (CI VM) | 10.250.253.2 | CI (스크립트 + systemd timer) | 없음 |
| server-307-09 | 10.250.251.107 | Gitea | 3000 |
| server-307-10 (개발 서버) | 10.250.251.95 | 작업 폴더, kind 클러스터 | |

VM은 모두 Rocky Linux 9.7, 4코어, 메모리 7.8GB, 루트 디스크 20GB입니다. 저장소 VM에는 50GB 볼륨을 더 붙여 `/var/lib/containers`에 마운트했습니다. 이미지와 볼륨이 모두 이 경로에 쌓입니다. VM끼리는 내부 IP로 바로 통신됩니다. 방화벽(firewalld)은 꺼져 있고 SELinux는 Enforcing입니다.

## 파일

| 파일 | 놓는 곳 | 내용 |
|---|---|---|
| `storage/seaweedfs.container` | 저장소 VM `/etc/containers/systemd/` | SeaweedFS. 8333만 VM 밖으로 열고 8888 · 9333은 VM 안에만 |
| `storage/ksdd2-db.container` | 저장소 VM `/etc/containers/systemd/` | PostgreSQL (mlflow DB, inference DB). 이미지는 zot의 `ksdd2/db` |
| `storage/zot.container` | 저장소 VM `/etc/containers/systemd/` | zot 레지스트리 |
| `storage/zot-config.json` | 저장소 VM `/etc/zot/config.json` | zot 설정. 받기는 누구나, 올리기 · 지우기는 admin만 |
| `gitea/gitea.container` | Gitea VM `/etc/containers/systemd/` | Gitea |
| `ci/poll.sh` | CI VM `~ci/ci/poll.sh` | 2분마다 main 커밋을 보고 새 커밋이면 저장소의 `ci/build.sh` 실행 |
| `ci/ci-poll.service` · `ci/ci-poll.timer` | CI VM `~ci/.config/systemd/user/` | 위 스크립트를 2분마다 부르는 사용자 systemd timer |
| `client/50-zot.conf` | 이미지를 올리거나 받는 VM `/etc/containers/registries.conf.d/` | zot가 HTTP 레지스트리라는 것을 podman에 알림 |

비밀값은 저장소에 두지 않습니다. 저장소 VM의 `/root/seaweedfs.env`(S3 키, 형식은 build.md 2절)와 `/etc/zot/htpasswd`(zot 계정)는 VM에서 직접 만듭니다.

## 저장소 VM 만들기

### 디스크와 podman

```bash
blkid /dev/vdb; echo "exit=$?"          # 아무것도 안 나오고 exit=2 면 빈 디스크
mkfs.xfs /dev/vdb
mkdir -p /var/lib/containers
cp /etc/fstab /root/fstab.orig
echo "UUID=$(blkid -s UUID -o value /dev/vdb) /var/lib/containers xfs defaults,nofail 0 0" >> /etc/fstab
systemctl daemon-reload && mount /var/lib/containers
dnf install -y podman httpd-tools
restorecon -R /var/lib/containers       # SELinux 라벨을 다시 붙임
```

`nofail`은 디스크가 빠져 있어도 부팅이 멈추지 않게 하는 옵션입니다.

### SeaweedFS

`/root/seaweedfs.env`(권한 600)를 만든 뒤 띄웁니다. 다른 서버에서 데이터를 옮겨 올 때는 그 서버에서 `podman volume export seaweedfs-data`로 내보내고, 여기서 `podman volume create seaweedfs-data && podman volume import seaweedfs-data <파일>`로 넣은 다음 띄웁니다.

```bash
podman pull docker.io/chrislusf/seaweedfs:4.54
cp infra/onprem/storage/seaweedfs.container /etc/containers/systemd/
systemctl daemon-reload && systemctl start seaweedfs
```

### zot

```bash
podman pull ghcr.io/project-zot/zot-linux-amd64:v2.1.23
mkdir -p /etc/zot && cp infra/onprem/storage/zot-config.json /etc/zot/config.json
htpasswd -Bc /etc/zot/htpasswd admin && chmod 600 /etc/zot/htpasswd    # 비밀번호를 물음. zot 는 bcrypt(-B)만 받음
podman run --rm -v /etc/zot:/etc/zot:ro,Z ghcr.io/project-zot/zot-linux-amd64:v2.1.23 verify /etc/zot/config.json
cp infra/onprem/storage/zot.container /etc/containers/systemd/
systemctl daemon-reload && systemctl start zot
```

`verify`는 설정 파일의 키 이름이 맞는지만 검사합니다. 띄운 직후에는 몇 초 동안 응답하지 않을 수 있습니다.

### PostgreSQL

zot에 올린 db 이미지를 그대로 씁니다. 데이터 폴더(볼륨 `ksdd2-pgdata`)가 이미 있으면 이미지가 초기화를 건너뛰므로, 계정과 비밀번호는 폴더 안에 있던 그대로 쓰이고 이 VM에 비밀값을 둘 필요가 없습니다.

0.7의 kind 클러스터에서 옮겨 온 방법입니다. 덤프를 복원하지 않고 데이터 폴더를 통째로 옮겼습니다. 빈 볼륨에 처음 뜨면 이미지가 inference DB와 스키마를 먼저 만들어서, 덤프 복원과 충돌하기 때문입니다.

```bash
# 개발 서버: app 을 먼저 멈춘 뒤 db 를 멈추고, db Pod 볼륨 폴더를 묶어 보냄 (계정 비밀번호 해시가 들어 있어 600)
kubectl scale -n ksdd2 deploy/ksdd2-app --replicas=0
kubectl scale -n ksdd2 sts/ksdd2-db --replicas=0
D=/var/local-path-provisioner/<pvc 폴더>        # kubectl get pv <pgdata-ksdd2-db-0 의 PV> 의 hostPath, 노드는 ksdd2-worker
podman exec ksdd2-worker tar -C $D --numeric-owner -cf - . > /root/ksdd2-pgdata-<날짜>.tar && chmod 600 /root/ksdd2-pgdata-<날짜>.tar
# 저장소 VM: 볼륨에 풀고 띄움
podman pull 10.250.253.246:5000/ksdd2/db:0.7
podman volume create ksdd2-pgdata && podman volume import ksdd2-pgdata /root/ksdd2-pgdata-<날짜>.tar
cp infra/onprem/storage/ksdd2-db.container /etc/containers/systemd/
systemctl daemon-reload && systemctl start ksdd2-db
podman logs ksdd2-db | grep 'Skipping initialization'     # 기존 데이터를 그대로 씀
```

그다음 개발 서버에서 `kubectl apply -k deploy/k8s`로 `ksdd2-db` Service를 이 VM으로 바꾸고 app을 다시 켭니다(`kubectl scale -n ksdd2 deploy/ksdd2-app --replicas=1`). 클러스터 안의 옛 StatefulSet(replicas 0)과 PVC는 되돌리기용으로 남겨 두었습니다.

빈 볼륨으로 처음 만들 때는 `POSTGRES_PASSWORD`와 `GRAFANA_READER_PASSWORD`가 필요합니다(값은 build.md 2절의 `DB_PASSWORD`, `GRAFANA_READER_PASSWORD`와 같게). 이 경우는 아직 해 보지 않았습니다.

## Gitea VM 만들기

```bash
dnf install -y podman
podman pull docker.gitea.com/gitea:28.4.0
cp infra/onprem/gitea/gitea.container /etc/containers/systemd/
systemctl daemon-reload && systemctl start gitea
```

다른 서버에서 옮겨 올 때는 SeaweedFS와 같은 방법으로 볼륨 `gitea-data`를 넣고 띄웁니다. 옮긴 뒤에는 볼륨 안의 `gitea/conf/app.ini`에서 `DOMAIN`, `SSH_DOMAIN`, `ROOT_URL`을 새 VM의 내부 IP로 바꿉니다. 옛 서버의 Gitea는 다시 켜지지 않게 재시작 정책을 끕니다(`podman update --restart=no gitea`). 두 곳에 push가 갈라지는 것을 막기 위해서입니다.

`app.ini`에서 회원가입은 막혀 있고(`DISABLE_REGISTRATION = true`), 로그인해야 저장소를 볼 수 있습니다(`REQUIRE_SIGNIN_VIEW = true`).

## CI VM 만들기

CI는 도구를 쓰지 않고 스크립트 둘로 나눴습니다. 저장소의 `ci/build.sh`가 할 일(스모크 테스트, 이미지 3개 빌드, zot에 커밋 앞 7자 태그로 push, Gitea 커밋 옆에 결과 표시)을 하고, 이 폴더의 `poll.sh`와 timer는 언제 돌릴지만 정합니다. Jenkins 같은 도구로 바꿀 때는 그 도구가 `bash ci/build.sh <커밋>`을 부르게 하면 되고 `build.sh`는 그대로 씁니다.

`ci` 계정의 rootless podman으로 빌드합니다. 저장소 코드를 실행하는 일이라 root로 돌리지 않습니다.

```bash
# root
dnf install -y podman python3.11
printf '[[registry]]\nlocation = "10.250.253.246:5000"\ninsecure = true\n' > /etc/containers/registries.conf.d/50-zot.conf   # client/50-zot.conf 와 같은 내용
useradd -m ci && loginctl enable-linger ci          # 로그인하지 않아도 ci 의 timer 가 돈다
# ci 계정 (su - ci)
mkdir -p ~/ci ~/.config/systemd/user
install -m 600 /dev/null ~/.config/ci.env && vi ~/.config/ci.env
podman login --authfile ~/.config/containers/auth.json 10.250.253.246:5000 -u admin
git clone http://10.250.251.107:3000/wonair/zero_defect.git ~/ci/work   # 계정 · 비밀번호(토큰)를 물음. poll.sh 가 이 폴더를 이어 씀
cp ~/ci/work/infra/onprem/ci/poll.sh ~/ci/ && cp ~/ci/work/infra/onprem/ci/ci-poll.* ~/.config/systemd/user/
bash ~/ci/poll.sh                                   # 한 번 손으로 돌려 봄
systemctl --user daemon-reload && systemctl --user enable --now ci-poll.timer
```

`~/.config/ci.env`에는 아래 네 줄을 넣습니다. 토큰은 Gitea의 설정 > 애플리케이션에서 저장소 읽기 · 쓰기 권한으로 만듭니다. 쓰기 권한은 커밋 상태를 표시하는 데 씁니다.

```
GITEA_URL=http://10.250.251.107:3000
GITEA_REPO=wonair/zero_defect
GITEA_USER=<Gitea 계정>
GITEA_TOKEN=<토큰>
```

`su - ci`로 들어가면 `systemctl --user`가 버스를 못 찾을 수 있습니다. 그때는 root에서 `sudo -u ci XDG_RUNTIME_DIR=/run/user/$(id -u ci) systemctl --user ...`로 실행합니다. 로그는 `~ci/ci/logs/<커밋>.log`에 남습니다.

## 확인

```bash
# 저장소 VM 에서
systemctl is-active seaweedfs ksdd2-db zot
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5000/v2/      # 200
# 다른 VM 에서
curl -s -o /dev/null -w '%{http_code}\n' http://10.250.253.246:8333/    # 403 (키 없이 물으면 거절, 정상)
curl -s http://10.250.253.246:5000/v2/_catalog; echo                    # 올린 이미지 목록
curl -s -o /dev/null -w '%{http_code}\n' http://10.250.251.107:3000/    # 200
```

## 이미지 올리기

이미지를 올리는 VM(지금은 개발 서버)에 `client/50-zot.conf`를 놓고 admin으로 로그인합니다.

```bash
cp infra/onprem/client/50-zot.conf /etc/containers/registries.conf.d/
podman login 10.250.253.246:5000 -u admin
for t in db app web; do podman tag localhost/ksdd2/$t:0.7 10.250.253.246:5000/ksdd2/$t:0.7 && podman push 10.250.253.246:5000/ksdd2/$t:0.7 || break; done
```

## 접속 (내 PC에서)

서비스는 모두 내부망에만 열려 있습니다. 개발 서버로 SSH 터널을 하나 열면서 다른 VM의 내부 IP로 넘기면 한 창으로 모두 열립니다.

```bash
ssh -L 3000:10.250.251.107:3000 -L 5001:10.250.253.246:5000 -L 8081:127.0.0.1:8081 <계정>@<개발 서버 주소> -p <SSH 포트>
```

| 내 PC 주소 | 연결되는 곳 |
|---|---|
| `localhost:3000` | Gitea |
| `localhost:5001` | zot 화면 (이미지 목록) |
| `localhost:8081` | 검사 화면 (kind) |

Gitea의 `ROOT_URL`은 다른 VM이 쓰는 내부 주소라서, 터널로 들어가면 클론 주소 등이 내부 IP로 보입니다. 외부 공개(콘솔의 외부 연결)는 HTTPS를 붙이기 전까지 하지 않습니다. HTTP로는 로그인 비밀번호가 평문으로 오가기 때문입니다.

## 백업

Gitea는 공식 명령 `gitea dump`로 저장소, DB, 설정을 zip 하나로 묶어 저장소 VM의 SeaweedFS(`backups/gitea/`)에 둡니다. 원본(Gitea VM)과 백업(저장소 VM)을 다른 VM에 두기 위해서입니다. zip에는 Gitea 비밀키와 계정 비밀번호 해시가 들어 있어 비밀값처럼 다룹니다.

```bash
# Gitea VM
podman exec -u git -w /tmp gitea gitea dump -c /data/gitea/conf/app.ini -f /tmp/gitea-dump.zip
podman cp gitea:/tmp/gitea-dump.zip /var/tmp/gitea-dump-$(date +%Y%m%d).zip && podman exec gitea rm /tmp/gitea-dump.zip
# 저장소 VM 으로 옮긴 뒤
podman cp gitea-dump-<날짜>.zip seaweedfs:/tmp/
podman exec seaweedfs weed filer.copy /tmp/gitea-dump-<날짜>.zip http://127.0.0.1:8888/buckets/backups/gitea/
```

## 알고 쓰는 한계

- 서비스마다 한 대뿐입니다. 저장소 VM이 죽으면 DB, 데이터 받기, 이미지 받기가 함께 멈춥니다.
- DB 원본이 SeaweedFS와 같은 VM에 있습니다. DB 백업을 만들 때는 SeaweedFS 말고 다른 VM에도 한 부 둡니다. DB 자동 백업은 아직 없습니다.
- 레지스트리와 Gitea가 HTTP입니다. HTTPS는 0.8의 HTTPS 항목에서 붙입니다.
- 백업은 손으로 한 번 했습니다. 자동 백업과 백업으로 복구해 보는 시험은 아직입니다.
- CI는 2분마다 확인하므로 push 후 시작까지 최대 2분 걸립니다. 빌드 중에 들어온 커밋은 건너뛰지 않고 다음 확인 때 main의 최신 커밋 하나만 빌드합니다. 오래된 이미지를 지우는 일은 아직 손으로 합니다.
- kind 클러스터는 아직 zot에서 받지 않고 `kind load`로 이미지를 넣습니다. VM 클러스터를 만들 때 zot에서 받게 합니다.
