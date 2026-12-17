import requests
def client():
 s=requests.Session();s.trust_env=False;return s
def tags(url):
 with client() as http:
  response=http.get(url+"/api/tags",timeout=(2,5));response.raise_for_status()
  return [m["name"] for m in response.json().get("models",[])]
