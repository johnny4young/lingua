cask "lingua" do
  arch arm: "arm64", intel: "x64"

  version "2.7.0"
  sha256 arm:   "ada1f58dca1a7039f5317bfe74f45762e6f85fdbc10d999615dc1f989f9e1767",
         intel: "f797a892ae256739feb159e4275f05d94a2bac05c335479d2a76450e9ae5b3f7"

  url "https://github.com/johnny4young/lingua/releases/download/v#{version}/Lingua-#{version}-mac-#{arch}.dmg"
  name "Lingua"
  desc "Multi-language code runner for your desktop"
  homepage "https://linguacode.dev/"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates true
  depends_on macos: :ventura

  app "lingua.app"

  zap trash: [
    "~/Library/Application Support/Lingua",
    "~/Library/Caches/com.lingua.app",
    "~/Library/Logs/Lingua",
    "~/Library/Preferences/com.lingua.app.plist",
    "~/Library/Saved Application State/com.lingua.app.savedState",
  ]
end
