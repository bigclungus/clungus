"""Offline tests for the optional HDMI sender."""
from concurrent.futures import Future
from io import BytesIO
import struct
import unittest
from unittest.mock import MagicMock, patch

import video


JPEG = b"\xff\xd8test\xff\xd9"


def part(frame, length=True):
    size = b"Content-Length: %d\r\n" % len(frame) if length else b""
    return b"--frame\r\nContent-Type: image/jpeg\r\n" + size + b"\r\n" + frame + b"\r\n"


class Fragmented(BytesIO):
    def read1(self, n):
        return self.read(min(n, 2))


class VideoTests(unittest.TestCase):
    def test_fragmented_mixed_parts(self):
        nested = b"\xff\xd8thumbnail" + JPEG + b"\xff\xd9"
        data = part(nested) + part(JPEG, False) + part(JPEG)
        self.assertEqual(list(video.frames(Fragmented(data))), [nested, JPEG, JPEG])
        [(sequence, count, packet)] = video.batches(Fragmented(data))
        self.assertGreater(sequence, 0)
        self.assertEqual(count, 3)
        self.assertEqual(packet, b"".join(struct.pack(">I", len(f)) + f for f in (nested, JPEG, JPEG)))

    def test_frame_limits_and_incomplete_reads(self):
        self.assertEqual(list(video.frames(BytesIO(part(JPEG)[:-3]))), [])
        for data in (part(b"\xff\xd8no trailer"), b"x" * 8200,
                     part(b"\xff\xd8" + b"x" * video.MAX_FRAME, False),
                     b"Content-Length: 2097153\r\n\r\n\xff\xd8"):
            with self.assertRaises(ValueError):
                list(video.frames(BytesIO(data)))

    def test_full_size_jpeg_splits_batch_before_limit(self):
        big = part(b"\xff\xd8" + b"x" * (video.MAX_FRAME - 4) + b"\xff\xd9")
        packets = list(video.batches(BytesIO(big + big + part(JPEG) * 2)))
        self.assertEqual([count for _, count, _ in packets], [1, 3])
        self.assertTrue(all(len(data) <= video.MAX_BATCH for _, _, data in packets))

    def test_demand_and_keepalive(self):
        with patch.object(video.http.client, "HTTPSConnection") as connect:
            conn = connect.return_value
            reply = conn.getresponse.return_value.__enter__.return_value
            relay = video.Relay("fixture")
            reply.status = 200
            for body in (b"{}", b"null", b'{"active":false}', b'{"active":"true"}'):
                reply.read.return_value = body
                self.assertFalse(relay.request())
            reply.read.return_value = b'{"active":true}'
            self.assertTrue(relay.request())
            reply.status = 204
            reply.read.return_value = b""
            for value in ("1", "0", None):
                reply.getheader.return_value = value
                self.assertEqual(relay.request(123, b"data"), value == "1")
            connect.assert_called_once()
            self.assertEqual(conn.request.call_args.kwargs["headers"]["X-Ember-Sequence"], "123")
            reply.status = 401
            with self.assertRaises(PermissionError):
                relay.request()
            conn.close.assert_called_once()

    def test_idle_sender_never_opens_capture(self):
        relay = MagicMock()
        relay.request.return_value = False
        with patch.object(video.http.client, "HTTPConnection") as source, \
                patch.object(video.time, "sleep", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                video.Sender(relay, None).run()
            source.assert_not_called()

    def test_upload_stops_when_viewer_leaves(self):
        job = Future()
        job.set_result(False)
        pool = MagicMock()
        pool.submit.return_value = job
        with patch.object(video.http.client, "HTTPConnection") as source:
            conn = source.return_value
            feed = conn.getresponse.return_value.__enter__.return_value
            feed.status = 200
            feed.read1.side_effect = BytesIO(part(JPEG) * 12).read1
            sender = video.Sender(MagicMock(), None)
            sender.stream(pool)
            self.assertEqual(sender.stats["accepted"], 3)
            pool.submit.assert_called_once()
            conn.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
