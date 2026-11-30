"""
桥用的邮件发送器：掉线发二维码、夜间总结发日志，都走它。
用法：
  python mail.py --subject "标题" --body "正文" [--attach 文件1 --attach 文件2]
环境变量：
  QQ_MAIL_USER  发件邮箱（必填）
  QQ_MAIL_AUTH  16 位授权码
  QQ_MAIL_TO    收件人（必填）
"""
import os
import sys
import smtplib
import ssl
import argparse
from email.header import Header
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.mime.base import MIMEBase
from email import encoders
from email.utils import formataddr


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--subject', required=True)
    ap.add_argument('--body', default='')
    ap.add_argument('--attach', action='append', default=[])
    ap.add_argument('--to', default=os.environ.get('QQ_MAIL_TO', ''))
    ap.add_argument('--user', default=os.environ.get('QQ_MAIL_USER', ''))
    ap.add_argument('--auth', default=os.environ.get('QQ_MAIL_AUTH', ''))
    ap.add_argument('--host', default='smtp.qq.com')
    ap.add_argument('--port', type=int, default=465)
    args = ap.parse_args()

    if not args.user or not args.to or not args.auth:
        print('缺少发件邮箱、收件人或授权码，发不了（用环境变量 QQ_MAIL_USER / QQ_MAIL_TO / QQ_MAIL_AUTH，或命令行参数）')
        sys.exit(2)

    msg = MIMEMultipart()
    msg['From'] = formataddr(('大肥鱼饿', args.user))
    msg['To'] = args.to
    msg['Subject'] = Header(args.subject, 'utf-8')
    if args.body:
        msg.attach(MIMEText(args.body, 'plain', 'utf-8'))

    for path in args.attach:
        if not os.path.exists(path):
            print(f'附件不存在，跳过：{path}')
            continue
        with open(path, 'rb') as fh:
            part = MIMEBase('application', 'octet-stream')
            part.set_payload(fh.read())
        encoders.encode_base64(part)
        part.add_header('Content-Disposition', 'attachment',
                        filename=('utf-8', '', os.path.basename(path)))
        msg.attach(part)

    try:
        ctx = ssl.create_default_context()
        with smtplib.SMTP_SSL(args.host, args.port, context=ctx, timeout=45) as s:
            s.login(args.user, args.auth)
            s.sendmail(args.user, [args.to], msg.as_string())
        print(f'已发送 → {args.to}')
    except Exception as e:
        print(f'发送失败：{e}')
        sys.exit(1)


if __name__ == '__main__':
    main()
