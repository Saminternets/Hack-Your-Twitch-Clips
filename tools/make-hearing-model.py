"""Makes app/hearing/yamnet.bin from Google's YAMNet weights. Only needed to change which sounds it knows.

  pip install h5py numpy
  curl -O https://storage.googleapis.com/audioset/yamnet.h5
  python tools/make-hearing-model.py yamnet.h5 app/hearing/yamnet.bin

YAMNet was made to name 521 sounds in any video. For laughing and shouting, reactions.npz holds a last layer
trained for the clipper instead. It was trained on about 5,500 clips of 10 seconds from the training part of
Kinetics-700 (https://github.com/cvdfoundation/kinetics-dataset), half of them mixed with the sound of games.
People labelled those clips as laughing, shouting, talking, singing, crying, whistling and so on.

Every layer is stored as one scale and one bias per output channel (float32), then its weights as int8.
Batch normalization is folded into the weights. Of the last layer, only speech is kept beside the two new sounds.
"""
import os
import sys

import h5py
import numpy as np

SPEECH = 0  # Its row in yamnet_class_map.csv.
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
reactions = np.load(os.path.join(os.path.dirname(__file__), "reactions.npz"))
# In the order of SOUNDS in app/hearing.ts.
write(
    np.concatenate([get("logits", "kernel")[:, [SPEECH]], reactions["kernel"]], axis=1),
    np.concatenate([get("logits", "bias")[[SPEECH]], reactions["bias"]]),
)
