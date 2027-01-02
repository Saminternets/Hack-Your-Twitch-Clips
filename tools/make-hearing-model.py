"""Makes app/hearing/yamnet.bin from Google's YAMNet weights. Only needed to change which sounds it knows.

  pip install h5py numpy
  curl -O https://storage.googleapis.com/audioset/yamnet.h5
  python tools/make-hearing-model.py yamnet.h5 app/hearing/yamnet.bin

Every layer is stored as one scale and one bias per output channel (float32), then its weights as int8.
Batch normalization is folded into the weights, and only the sounds in CLASSES are kept of the last layer.
"""
import sys

import h5py
import numpy as np

# Rows of yamnet_class_map.csv, in the order of SOUNDS in app/hearing.ts.
CLASSES = [0, 6, 7, 8, 9, 11, 13, 15, 16, 17, 18, 39, 58, 61, 62, 132]
EPSILON = 1e-4

source = h5py.File(sys.argv[1])
found = {}
source.visititems(lambda name, item: found.update({name.split(":")[0]: np.array(item)}) if hasattr(item, "shape") else None)


def get(layer, name):
    return found[f"{layer}/{layer}/{name}"]


out = open(sys.argv[2], "wb")


def write(weights, bias):
    """Weights with the output channels last."""
    flat = weights.reshape(-1, weights.shape[-1])
    scale = np.maximum(np.abs(flat).max(axis=0), 1e-12) / 127
    out.write(scale.astype("<f4").tobytes())
    out.write(bias.astype("<f4").tobytes())
    out.write(np.round(flat / scale).astype("i1").tobytes())


def normalized(layer, kernel):
    spread = np.sqrt(get(f"{layer}/bn", "moving_variance") + EPSILON)
    return kernel / spread, get(f"{layer}/bn", "beta") - get(f"{layer}/bn", "moving_mean") / spread


write(*normalized("layer1/conv", get("layer1/conv", "kernel")))
for i in range(2, 15):
    depthwise = f"layer{i}/depthwise_conv"
    pointwise = f"layer{i}/pointwise_conv"
    write(*normalized(depthwise, get(depthwise, "depthwise_kernel")[..., 0]))
    write(*normalized(pointwise, get(pointwise, "kernel")))
write(get("logits", "kernel")[:, CLASSES], get("logits", "bias")[CLASSES])
