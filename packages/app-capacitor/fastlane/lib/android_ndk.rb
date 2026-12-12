# frozen_string_literal: true

require 'open3'

# The Android NDK every release build uses, pinned as ndkVersion in
# variables.gradle. The Android Gradle plugin strips native libraries and
# extracts their debug symbols with it, and cargo-ndk builds the Rust libraries
# with it. Without the pinned NDK installed, Gradle only warns, then packages
# the libraries unstripped and writes no native-debug-symbols.zip.
module AndroidNdk
  class Error < StandardError; end

  PINNED_VERSION_PATTERN = /^\s*ndkVersion\s*=\s*['"](?<version>[^'"]+)['"]/
  SDK_DIR_PATTERN = /^\s*sdk\.dir\s*=\s*(?<path>.+?)\s*$/

  module_function

  def pinned_version(variables_path)
    match = PINNED_VERSION_PATTERN.match(File.read(variables_path))
    raise Error, "#{variables_path} pins no ndkVersion" if match.nil?

    match[:version]
  end

  # The SDK Gradle builds with: local.properties sdk.dir, then ANDROID_HOME,
  # then ANDROID_SDK_ROOT.
  def sdk_root(environment, local_properties_path)
    candidates = [local_sdk_dir(local_properties_path), environment['ANDROID_HOME'], environment['ANDROID_SDK_ROOT']]
    root = candidates.map { |value| value.to_s.strip }.find { |value| !value.empty? }
    return root unless root.nil?

    raise Error, "No Android SDK: set ANDROID_HOME or sdk.dir in #{local_properties_path}."
  end

  def local_sdk_dir(local_properties_path)
    return nil unless File.file?(local_properties_path)

    SDK_DIR_PATTERN.match(File.read(local_properties_path))&.[](:path)
  end

  # The pinned NDK's directory, installed with the SDK's sdkmanager first when
  # it is missing. installer receives the SDK root and the NDK version.
  def ensure_installed!(sdk_root, version, installer: method(:install))
    home = File.join(sdk_root, 'ndk', version)
    installer.call(sdk_root, version) unless installed?(home)
    return home if installed?(home)

    raise Error, "Android NDK #{version} is not installed at #{home}."
  end

  def installed?(home)
    File.directory?(File.join(home, 'toolchains/llvm/prebuilt'))
  end

  def install(sdk_root, version)
    sdkmanager = File.join(sdk_root, 'cmdline-tools/latest/bin/sdkmanager')
    unless File.executable?(sdkmanager)
      raise Error, "Android NDK #{version} is missing and #{sdkmanager} is not installed to fetch it."
    end

    # No terminal answers a license prompt here, so an unaccepted license fails.
    output, status = Open3.capture2e(sdkmanager, '--install', "ndk;#{version}", stdin_data: '')
    return if status.success?

    raise Error, "sdkmanager could not install ndk;#{version}. Accept the SDK licenses with " \
                 "`#{sdkmanager} --licenses`, then retry.\n#{output.lines.last(5).join}"
  end
end
