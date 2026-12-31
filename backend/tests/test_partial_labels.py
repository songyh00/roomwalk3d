import numpy as np
import torch
import torch.nn.functional as F

from backend.floorplan import classes as C
from training.data import INSIDE, NOT_OPENING, NOT_ROOM, encode_partial
from training.prepare_aihub import assign, group
from training.train import loss_fn

W = torch.tensor([0.5, 1.0, 3.0, 3.0, 0.5, 1.0, 1.0])


def old_loss(logits, target):
    prob, valid, dice = logits.softmax(1), target != C.IGNORE, []
    for c in (1, 2, 3):
        p, t = prob[:, c][valid], (target[valid] == c).float()
        if t.any():
            dice.append(1 - (2 * (p * t).sum() + 1) / (p.sum() + t.sum() + 1))
    return F.cross_entropy(logits, target, weight=W, ignore_index=C.IGNORE) + torch.stack(dice).mean()


def test_loss_is_unchanged_for_full_labels():
    torch.manual_seed(0)
    x, y = torch.randn(2, 7, 16, 16), torch.randint(0, 7, (2, 16, 16))
    y[0, :3] = C.IGNORE
    assert torch.allclose(loss_fn(x, y, W, [1, 2, 3]), old_loss(x, y))


def confident(cls):
    x = torch.full((1, 7, 4, 4), -10.0)
    x[:, cls] = 10
    return x


def test_partial_labels_only_punish_what_is_known():
    good = {NOT_OPENING: (0, 4, 5, 6), INSIDE: (4, 5, 6), NOT_ROOM: (0, 1, 2, 3)}
    for code, allowed in good.items():
        y = torch.full((1, 4, 4), code)
        for cls in range(7):
            loss = loss_fn(confident(cls), y, W, [1, 2, 3]).item()
            assert loss < 0.01 if cls in allowed else loss > 5, (code, cls)


def test_partial_only_batch_has_finite_gradients():
    x = torch.randn(1, 7, 4, 4, requires_grad=True)
    loss_fn(x, torch.full((1, 4, 4), C.IGNORE), W, [1, 2, 3]).backward()
    assert torch.isfinite(x.grad).all()


def test_encoding():
    assert encode_partial(np.array([[0, 1, 2, 3, 255]], np.uint8), "STR").tolist() == [[NOT_OPENING, 1, 2, 3, 255]]
    assert encode_partial(np.array([[0, 7, 300]], np.uint16), "SPA").tolist() == [[NOT_ROOM, INSIDE, INSIDE]]


def test_groups_join_similar_and_mirrored_plans():
    rng = np.random.default_rng(0)
    a, m, other = rng.integers(0, 256, (3, 32), np.uint8)  # m은 a의 좌우 반전이라고 본다
    near = a.copy()
    near[0] ^= 0b111
    g = group(np.stack([a, near, m, other]), np.stack([m, m, a, other]), 10)
    assert g[0] == g[1] == g[2] != g[3]


def test_split_keeps_groups_together():
    rows = [dict(key=f"{k}_{i}", kind=k) for i in range(400) for k in ("STR", "SPA")]
    groups = np.array([i // 4 for i in range(400) for _ in range(2)])
    assign(rows, groups)
    for g in range(100):
        rs = [r for r, x in zip(rows, groups) if x == g]
        used = {r["split"] for r in rs} - {"unused"}
        assert len(used) == 1
        if used != {"train"}:  # 평가에는 묶음마다 종류별로 하나씩
            assert sorted(r["kind"] for r in rs if r["split"] != "unused") == ["SPA", "STR"]
    assert {r["split"] for r in rows} == {"train", "val", "test", "unused"}
