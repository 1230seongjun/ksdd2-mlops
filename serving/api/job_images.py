"""대기 중인 검사 이미지를 파일로 저장하고 읽는다 (내용이 바뀌었는지 SHA-256 으로 확인)."""

import hashlib
import os
import re
import stat
from pathlib import Path
from uuid import UUID


class ImageIntegrityError(Exception):
    pass


def image_relative_path(job_id, content_hash):
    job_id = UUID(str(job_id))
    if not re.fullmatch(r"[0-9a-f]{64}", content_hash):
        raise ValueError("Invalid SHA-256")

    return f"images/{job_id}-{content_hash}.img"


def storage_root(root):
    path = Path(root)
    if not path.is_absolute() or not path.is_dir():
        raise ValueError("Storage root must be an existing absolute directory")

    if (path / "images").is_symlink():
        raise ValueError("Image directory must not be a symlink")

    return path


def read_image(root, job_id, content_hash, max_file_size):
    path = storage_root(root) / image_relative_path(job_id, content_hash)

    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)

    with os.fdopen(fd, "rb") as source:
        if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
            raise ImageIntegrityError("Not a regular file")

        data = source.read(max_file_size + 1)

    if not data or len(data) > max_file_size:
        raise ImageIntegrityError("Invalid image size")

    if hashlib.sha256(data).hexdigest() != content_hash:
        raise ImageIntegrityError("Image checksum mismatch")

    return data


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def save_image(root, job_id, data):
    if not data:
        raise ValueError("Empty image")

    root = storage_root(root)
    content_hash = hashlib.sha256(data).hexdigest()
    relative_path = image_relative_path(job_id, content_hash)
    target = root / relative_path

    target.parent.mkdir(mode=0o770, exist_ok=True)
    sync_directory(root)

    try:
        read_image(root, job_id, content_hash, len(data))
    except (FileNotFoundError, ImageIntegrityError):
        pass   # 처음 저장하거나, 전에 쓰다 만 파일이 남음
    else:
        sync_directory(target.parent)
        return relative_path, content_hash

    # 임시 파일의 이름을 바꾸지 않는다: SeaweedFS 에서 쓰자마자 이름을 바꾸면 빈 파일로 남을 수 있다 (stage 에서 발생).
    # 작업은 이 함수가 끝난 뒤 DB 에 등록되므로, 쓰다 만 파일을 Consumer 가 읽을 일은 없다.
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())
    sync_directory(target.parent)

    return relative_path, content_hash
