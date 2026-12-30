# Cochlea construction fixtures

Six synthetic phantoms with known truth and no patient data, for `src/cochlea/tests.rs`. Each is the exact input of
the reference construction and what the Python module returned for it.

- Written by `checks/make_parity_fixtures.py` in the cochlea research repository, from the phantoms of
  `checks/reference_phantom.py` there, with `prepare/reference.py` (parameters `ref-v2`, sha256 in `fixtures.json`).
- `NAME.mask.zlib`: `numpy.packbits` of the C-ordered boolean volume, most significant bit first, zlib-compressed.
- `NAME.json`: shape, voxel-to-world affine, round-window and seed points in world mm, the parameters, checkpoints
  (crop, largest component, surface points, cylinder grid), the expected frame, fit diagnostics, raw track (rounded
  to 5 decimals), smoothed wall (5 decimals) and measures, and the phantom's truth.

| File | SHA-256 |
| --- | --- |
| `fixtures.json` | `fc783d82215ae92b7fe6766adf6f4d5c7cc6ed7996c5cfa04cfb8fed439738f0` |
| `phantom_ct_r_vestibule_torus.json` | `763b40bab499c1a73c6ec0bbbe730cfcfbdf45efce0cf870cb797b5346d36068` |
| `phantom_ct_r_vestibule_torus.mask.zlib` | `f3b8a3dc7a4a3d643e009be12ca5467cc886555d535b80530c09233edc29f91a` |
| `phantom_fine_l_solid_cap_notch.json` | `ed07cef2272b393e6304bbe9229121e081438f1859035cc545025eca15bb9a02` |
| `phantom_fine_l_solid_cap_notch.mask.zlib` | `6b86d4388bcc6b0d931c0ecf9bd5c48ced770c1aa85272f1bec2530a5d81364d` |
| `phantom_fine_l_vestibule_torus.json` | `049b037788abb58cbc8284284c30d76e454a535cadeba38ccf952b8a78e2d1b7` |
| `phantom_fine_l_vestibule_torus.mask.zlib` | `355caf330aeaa77a86b192faafcc1e948cc535af24cebf85f91cebcb788cb9f8` |
| `phantom_fine_r_cochlea.json` | `88b644869f54563a382d069eb9d3c557174dcb948f67cbc450c62a96aa82969e` |
| `phantom_fine_r_cochlea.mask.zlib` | `cc0ce5edd2f598ff6e82e4be118c34d86596cac8926e03a3ec4c8c9fdf7c6a6e` |
| `phantom_fine_r_neck_540_600.json` | `49ec27e524634ecf24a159eaf2e56789adf8d43af4e0421cceea152d15de4c9b` |
| `phantom_fine_r_neck_540_600.mask.zlib` | `8a437bff4b27bb368013ba1c347ca777c4a270fb2d919703493224ee951f6afb` |
| `phantom_fine_r_solid_cap_400.json` | `2f2d70ce515bb6393c990d6f865157d4c156cd752c446e3739cec01b621ab467` |
| `phantom_fine_r_solid_cap_400.mask.zlib` | `992bd3e3d81c0f39879fda0616f96e2894e2b90e655b8d53c863c00b3e882185` |

Fixtures written elsewhere in the same format, such as the open label crops the script writes for local checks
only, run with `COCHLEA_FIXTURES=/path/to/dir cargo test --release cochlea::tests::fixtures_elsewhere -- --ignored`.
Those stay out of this repository.
