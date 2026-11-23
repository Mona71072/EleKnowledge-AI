#!/bin/bash
# rag-stream の起動（Lambda Web Adapter の zip 構成。ハンドラーにこのファイルを指定する）。
# boto3 はランタイム付属のものを使う。
PYTHONPATH=$PYTHONPATH:$LAMBDA_RUNTIME_DIR exec python stream_app.py
