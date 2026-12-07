"""Export LiteMedSAM to two ONNX files for the browser.

    encoder.onnx  image  float32[1,3,256,256] (0..1, padded)  ->  embedding float32[1,256,64,64]
    decoder.onnx  embedding + box float32[1,4] (x0,y0,x1,y1 in 256 px)  ->  logits float32[1,1,256,256], iou float32[1,1]

Usage (from a checkout of github.com/bowang-lab/MedSAM, branch LiteMedSAM, with the official
lite_medsam.pth, SHA-256 79d8c9dca6db4d69d3f905579e5250af05e859fff9c1f543e89a513c3028ce76):

    PYTHONPATH=path/to/MedSAM python export_litemedsam.py lite_medsam.pth out_dir

Each exported graph is checked against PyTorch with onnxruntime before the script exits.
"""

import hashlib
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
import torch
from torch import nn

from segment_anything.modeling import MaskDecoder, PromptEncoder, TwoWayTransformer
from tiny_vit_sam import TinyViT

EXPECTED_SHA256 = "79d8c9dca6db4d69d3f905579e5250af05e859fff9c1f543e89a513c3028ce76"


def build():
    encoder = TinyViT(
        img_size=256, in_chans=3, embed_dims=[64, 128, 160, 320], depths=[2, 2, 6, 2], num_heads=[2, 4, 5, 10],
        window_sizes=[7, 7, 14, 7], mlp_ratio=4.0, drop_rate=0.0, drop_path_rate=0.0, use_checkpoint=False,
        mbconv_expand_ratio=4.0, local_conv_size=3, layer_lr_decay=0.8,
    )
    prompt = PromptEncoder(embed_dim=256, image_embedding_size=(64, 64), input_image_size=(256, 256), mask_in_chans=16)
    decoder = MaskDecoder(
        num_multimask_outputs=3,
        transformer=TwoWayTransformer(depth=2, embedding_dim=256, mlp_dim=2048, num_heads=8),
        transformer_dim=256, iou_head_depth=3, iou_head_hidden_dim=256,
    )
    return encoder, prompt, decoder


class Model(nn.Module):
    """Same module names as MedSAM_Lite, so the checkpoint loads strictly."""

    def __init__(self):
        super().__init__()
        self.image_encoder, self.prompt_encoder, self.mask_decoder = build()


class Decoder(nn.Module):
    """Box prompt + embedding -> single-mask logits (multimask_output=False, as LiteMedSAM inference)."""

    def __init__(self, model: Model):
        super().__init__()
        self.prompt = model.prompt_encoder
        self.decoder = model.mask_decoder
        # Constant positional encoding of the 64x64 embedding grid.
        self.register_buffer("image_pe", model.prompt_encoder.get_dense_pe().detach().clone())

    def forward(self, embedding, box):
        sparse, dense = self.prompt(points=None, boxes=box[:, None, :], masks=None)
        logits, iou = self.decoder(
            image_embeddings=embedding,
            image_pe=self.image_pe,
            sparse_prompt_embeddings=sparse,
            dense_prompt_embeddings=dense,
            multimask_output=False,
        )
        return logits, iou


def check(path: Path, feeds: dict, expected):
    session = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    got = session.run(None, feeds)
    for g, e in zip(got, expected):
        err = float(np.abs(g - e.detach().numpy()).max())
        print(f"  {path.name}: max |onnx - torch| = {err:.2e}")
        assert err < 1e-3, f"{path.name} differs from PyTorch"


def main(weights: str, out_dir: str):
    digest = hashlib.sha256(Path(weights).read_bytes()).hexdigest()
    assert digest == EXPECTED_SHA256, f"unexpected checkpoint {digest}"
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    model = Model()
    # weights_only: the checkpoint is a plain state dict; refuse anything that would run code.
    state = torch.load(weights, map_location="cpu", weights_only=True)
    model.load_state_dict(state, strict=True)
    model.eval()

    torch.manual_seed(0)
    image = torch.rand(1, 3, 256, 256)
    with torch.no_grad():
        embedding = model.image_encoder(image)
    torch.onnx.export(
        model.image_encoder, (image,), out / "encoder.onnx", input_names=["image"], output_names=["embedding"],
        opset_version=17, dynamo=False,
    )
    check(out / "encoder.onnx", {"image": image.numpy()}, [embedding])

    decoder = Decoder(model).eval()
    box = torch.tensor([[60.0, 70.0, 180.0, 200.0]])
    with torch.no_grad():
        logits, iou = decoder(embedding, box)
    torch.onnx.export(
        decoder, (embedding, box), out / "decoder.onnx", input_names=["embedding", "box"], output_names=["logits", "iou"],
        opset_version=17, dynamo=False,
    )
    check(out / "decoder.onnx", {"embedding": embedding.numpy(), "box": box.numpy()}, [logits, iou])

    for f in ("encoder.onnx", "decoder.onnx"):
        p = out / f
        print(f"{f}: {p.stat().st_size / 1e6:.1f} MB  sha256 {hashlib.sha256(p.read_bytes()).hexdigest()}")


if __name__ == "__main__":
    main(*sys.argv[1:3])
