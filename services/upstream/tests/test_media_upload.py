from unittest.mock import Mock, call

import pytest

import media_upload as media
from deps import ApiError
from of_client import API_BASE, OFAPIError

LOCATION = "https://of2transcoder.s3-accelerate.amazonaws.com/upload/42/voice.wav"


@pytest.fixture
def client(monkeypatch):
    client = Mock(user_id="42", user_agent="test")
    client.get.return_value = Mock(status_code=404)
    client.me.return_value = {"upload": {"geoUploadArgs": {"additional": {"user": 42}, "needThumbs": True}}}
    client.post_json.return_value = {"key": "upload/42/voice.wav", "putUrl": LOCATION + "?signed", "uploadToken": "token"}
    client.http.proxies = {}
    client.http.post.return_value = Mock(status_code=200)
    client.http.post.return_value.json.return_value = {
        "host": "convert1.onlyfans.com", "processId": "p", "thumbs": [{"id": 9}], "extra": "x",
    }
    client.put.return_value = Mock(status_code=200, headers={"etag": '"abc"'})
    monkeypatch.setattr(media.requests, "put", client.put)
    monkeypatch.setattr(media, "CurlMime", client.mime)
    return client


def test_new_recording(client):
    result = media.upload(client, b"abc", "voice.wav", "audio/wav")
    assert result == {"size": 3, "filename": "voice.wav", "deduped": False, "media_id": None,
                      "send_with": [{"processId": "p", "host": "convert1.onlyfans.com", "name": "voice.wav",
                                     "thumbId": 9, "extra": "x"}]}
    client.get.assert_called_once_with(f"{API_BASE}/vault/media/hash",
                                       params={"h": "900150983cd24fb0d6963f7d28e17f72", "size": 3})
    assert client.put.call_args.kwargs["allow_redirects"] is False
    assert client.put.call_args.kwargs["data"] == b"abc"
    fields = {c.kwargs["name"]: c.kwargs["data"] for c in client.mime.return_value.addpart.call_args_list}
    assert fields == {"file[Key]": "upload/42/voice.wav", "file[Location]": LOCATION, "file[Bucket]": "of2transcoder",
                      "file[uploadToken]": "token", "file[ETag]": '"abc"', "file[secure]": "false",
                      "file[name]": "voice.wav", "additional[user]": "42", "needThumbs": "true"}
    client.mime.return_value.close.assert_called_once()


def test_duplicate(client):
    client.get.return_value.status_code = 200
    client.get.return_value.json.return_value = {"mediaId": 77}
    result = media.upload(client, b"abc", "voice.wav", "audio/wav")
    assert result["media_id"] == 77 and result["send_with"] == [77] and result["deduped"]
    client.post_json.assert_not_called()
    client.put.assert_not_called()


def test_multipart(client, monkeypatch):
    monkeypatch.setattr(media, "PART_SIZE", 2)
    client.post_json.side_effect = [
        {"key": "upload/42/voice.wav", "uploadId": "up",
         "keys": [{"part": i, "putUrl": LOCATION + f"?part={i}"} for i in (2, 1)]},
        {"ETag": '"done-2"'},
    ]
    media.upload(client, b"abc", "voice.wav", "audio/wav")
    assert [c.kwargs["data"] for c in client.put.call_args_list] == [b"ab", b"c"]
    assert client.post_json.call_args_list[0].kwargs["json_body"]["parts"] == 2
    assert client.post_json.call_args == call(f"{API_BASE}/upload/signed/finish", json_body={
        "parts": [{"ETag": "abc", "PartNumber": 1}, {"ETag": "abc", "PartNumber": 2}],
        "key": "upload/42/voice.wav", "uploadId": "up", "secure": False, "userPrefix": "upload"})
    client.mime.return_value.addpart.assert_any_call(name="file[ETag]", data='"done-2"')


@pytest.mark.parametrize("filename, mime", [("../x", "audio/wav"), ("x", "audio/wav\nX: 1"), ("x", "text/html")])
def test_bad_input(client, filename, mime):
    with pytest.raises(ApiError) as err:
        media.upload(client, b"abc", filename, mime)
    assert err.value.status == 422
    client.get.assert_not_called()


def test_foreign_storage(client):
    client.post_json.return_value["putUrl"] = "https://example.com/upload"
    with pytest.raises(ApiError):
        media.upload(client, b"abc", "voice.wav", "audio/wav")
    client.put.assert_not_called()


def test_missing_etag(client):
    client.put.return_value.headers = {}
    with pytest.raises(ApiError):
        media.upload(client, b"abc", "voice.wav", "audio/wav")
    client.http.post.assert_not_called()


def test_rejected_lookup(client):
    client.get.return_value.status_code = 401
    with pytest.raises(OFAPIError) as error:
        media.upload(client, b"abc", "voice.wav", "audio/wav")
    assert error.value.response is client.get.return_value
    client.post_json.assert_not_called()


def test_storage_error_redacts_location(client):
    client.put.side_effect = media.requests.exceptions.Timeout("secret url")
    with pytest.raises(ApiError) as err:
        media.upload(client, b"abc", "voice.wav", "audio/wav")
    assert err.value.code == "upload_storage_unreachable"
    client.http.post.assert_not_called()


def test_refuse_hidden_duplicate(client):
    client.get.return_value.status_code = 200
    client.get.return_value.json.return_value = {"id": 77, "hidden": True}
    with pytest.raises(ApiError) as err:
        media.upload(client, b"abc", "voice.wav", "audio/wav")
    assert err.value.status == 409
    client.post_json.assert_not_called()


def test_conversion_requires_claim(client):
    client.http.post.return_value.json.return_value = {"error": "failed"}
    with pytest.raises(ApiError) as err:
        media.upload(client, b"abc", "voice.wav", "audio/wav")
    assert err.value.code == "invalid_upload_claim"
    client.mime.return_value.close.assert_called_once()
