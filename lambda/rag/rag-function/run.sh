#!/bin/bash
# rag-stream の起動（Lambda Web Adapter の zip 構成。ハンドラーにこのファイルを指定する）。
# boto3 はランタイム付属のものを使う。
# -u は消さない。Web Adapter の下では標準出力がパイプになり、-u が無いと print のログ
# （rag_request など）がバッファに残ったまま CloudWatch に届かない。
PYTHONPATH=$PYTHONPATH:$LAMBDA_RUNTIME_DIR exec python -u stream_app.py
